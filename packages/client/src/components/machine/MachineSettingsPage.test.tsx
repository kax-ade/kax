import type {
  MachineModel,
  MachineModelDefault,
  MachineModelHarvest,
  MachineProvider,
  OrgTree,
  ProjectInfo,
  SessionSummary,
} from "@cadre/protocol";
import { MachineSettingsDialog } from "./MachineSettingsDialog.js";
import { resetMachineSettingsDialog } from "./machineSettingsDialogStore.js";
import { useState } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { pickOption } from "../../test-support/select.js";
import { MachineRowMenu } from "../MachineRowMenu.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";
import { resetWorkspacePage } from "../workspacePages/route.js";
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
 * Machine settings, from the menu item that opens it down to the one route that registers a folder.
 *
 * That entry point's own case is here rather than in `MachineRowMenu`'s suite, because "the item
 * opens the modal" and "the modal registers a folder" are one behaviour split across two files, and
 * a test that only proved the item changed some state would not have caught the stub this replaced.
 * It was a gear until 2026-08-28; the accessible name did not change with it.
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
    // The Node.js page asks this; it is not what these cases are about.
    readMachineNode: vi.fn(async () => ({ resolution: { node: null, configured: null, system: null, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 }, version: "v0", installing: false })),
    // General's default-name field asks this on mount, for whichever machine the page is about.
    readMachineName: vi.fn(async () => ({ name: null, hostname: "studio-host", version: "v1" })),
    writeMachineName: vi.fn(async () => ({ name: null, hostname: "studio-host", version: "v1" })),
    readMachineModels: vi.fn(async () => ({ models: [] as MachineModel[], modelVersions: [], modelDefaults: [] })),
    writeMachineModels: vi.fn(async () => ({ models: [] as MachineModel[], modelVersions: [], modelDefaults: [] })),
    readMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    writeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    writeMachineProviderExecutable: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    readMachinePlugins: vi.fn(async () => ({ plugins: [] })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [] })),
    discoverProviderModels: vi.fn(async () => ({
      vendor: "claude" as const,
      profileId: "p1",
      endpoint: "https://gw.example/v1/models",
      modelIds: [],
      reported: 0,
    })),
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

function seed(options: { projects?: ProjectInfo[]; sessions?: SessionSummary[]; org?: OrgTree; online?: boolean; remote?: boolean } = {}) {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: options.remote ?? true });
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

/*
  The page is route state now, so a case that opened it through a caller could leak its route into
  the next one -- `route.ts` is a module-level slot and vitest shares the module graph across a file.
*/
beforeEach(() => {
  resetWorkspacePage();
});

function renderModal(store: ReturnType<typeof createSessionStore>, controller: Controller) {
  return render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "general", nonce: 1 }}
      />
    </AppProvider>,
  );
}

/** The provider detail page used by the model and auth editor cases below. */
function renderProviders(store: ReturnType<typeof createSessionStore>, controller: Controller) {
  return render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "providers", vendor: "claude", nonce: 1 }}
      />
    </AppProvider>,
  );
}

/** The normal Providers destination, which opens on the provider list. */
function renderProviderList(store: ReturnType<typeof createSessionStore>, controller: Controller) {
  return render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "providers", nonce: 1 }}
      />
    </AppProvider>,
  );
}

/** Compatibility helper for the legacy provider cases kept below for reference. */
async function selectProvider(vendor: "Claude" | "Codex" | "Gemini") {
  const item = await screen.findByRole("button", { name: vendor });
  await userEvent.click(item);
  return item;
}

function model(over: Partial<MachineModel> & Pick<MachineModel, "vendor" | "id">): MachineModel {
  return { label: over.id, source: "vendor", ...over };
}

/**
 * **Real ids, measured against the live vendors on 2026-08-25**, because the whole point of the
 * grouping rule is that these two lists cannot be de-duplicated against each other.
 *
 * `claude 2.1.218` harvests CLI aliases (`default`, `sonnet`, `claude-opus-5[1m]`); `BUILTIN_MODELS`
 * holds API-form ids (`claude-sonnet-5`, `claude-opus-5-5`). A fixture made of invented ids would
 * make a blind union look fine, which is exactly the bug being fenced.
 */
const MODELS: MachineModel[] = [
  model({ vendor: "claude", id: "default", label: "Default" }),
  model({ vendor: "claude", id: "sonnet", label: "Sonnet", description: "Balanced", resolvedModel: "claude-sonnet-5" }),
  model({ vendor: "claude", id: "claude-opus-5[1m]", label: "Opus 5 (1M)" }),
  model({ vendor: "claude", id: "claude-next-preview", source: "custom" }),
  // Gemini reports no list: `default` and what a person added are all it has.
  model({ vendor: "gemini", id: "default", label: "Default" }),
  model({ vendor: "gemini", id: "gemini-3-pro", source: "custom" }),
];

/**
 * Claude's harvest ran and **failed**; gemini can never be harvested at all; codex is absent, which
 * is the third thing again -- no attempt has been made. Rendering all three the same way was the
 * defect `MachineModelHarvest` exists to fix.
 */
const HARVEST: MachineModelHarvest[] = [
  { vendor: "claude", outcome: "timed-out", detail: "initialize did not answer in 5s" },
  { vendor: "gemini", outcome: "unsupported" },
];

const PROVIDERS: MachineProvider[] = [
  {
    vendor: "claude",
    mode: "cli",
    profiles: [],
    reference: {
      path: "/home/u/.claude.json",
      entries: [
        { key: "account.email", value: "a@example.com" },
        { key: "account.organization", value: "Acme" },
      ],
    },
    // **A different file from the reference above**, which is the whole reason both are reported:
    // the reference is the OAuth login in `~/.claude.json` and this mode reads an `env` block out of
    // `~/.claude/settings.json`.
    settingsFile: {
      paths: ["/home/u/.claude/settings.json"],
      baseUrl: "https://gateway.example/v1",
      hasToken: true,
    },
  },
  {
    vendor: "codex",
    mode: "profile",
    activeProfileId: "p1",
    profiles: [{ id: "p1", name: "Proxy", baseUrl: "https://api.alayalab.ai/v1", hasToken: true, models: ["gpt-5.6-sol"] }],
    reference: {
      path: "/home/u/.codex/config.toml",
      entries: [{ key: "provider.name", value: "cliproxyapi" }],
    },
    // Two files, because codex keeps its endpoint and its key apart.
    settingsFile: {
      paths: ["/home/u/.codex/config.toml", "/home/u/.codex/auth.json"],
      baseUrl: "http://192.0.2.30:18789/v1",
      hasToken: true,
    },
  },
  // No `reference` at all: CADRE reads none of gemini's own configuration, which is not the same
  // statement as looking and finding nothing.
  { vendor: "gemini", mode: "cli", profiles: [] },
];

/**
 * The tokens a current daemon answers a read with (#370). Named rather than inline because the
 * assertions below check that the *claude* one is what a claude write carries back.
 */
const VERSIONS = [
  { vendor: "claude" as const, version: "v-claude-1" },
  { vendor: "codex" as const, version: "v-codex-1" },
  { vendor: "gemini" as const, version: "v-gemini-1" },
];

/** The auth half's tokens (#419), distinct from the models ones because they describe another file. */
/** No vendor has a machine default here, which is what most machines look like. */
const DEFAULTS: MachineModelDefault[] = [];

const AUTH_VERSIONS = [
  { vendor: "claude" as const, version: "v-claude-auth-1" },
  { vendor: "codex" as const, version: "v-codex-auth-1" },
  { vendor: "gemini" as const, version: "v-gemini-auth-1" },
];

function snapshot(over: Partial<MachineProvidersSnapshot> = {}): MachineProvidersSnapshot {
  return {
    providers: PROVIDERS,
    models: MODELS,
    harvest: HARVEST,
    modelVersions: VERSIONS,
    providerVersions: AUTH_VERSIONS,
    modelDefaults: DEFAULTS,
    ...over,
  };
}

/**
 * The menu, already open where a right-click put it, with the state that closing it needs.
 *
 * `MachineRowMenu` is a *controlled* menu now: it is the row's context menu, so the row owns the
 * position and the closing (see `MachineSection`). This harness is that owner in miniature -- and it
 * has to be a real `useState` rather than a fixed prop, because the case below is precisely about
 * the menu content unmounting while the modal it opened stays.
 */
function OpenMenu({ machineId = "m-1", name = "Studio" }: { machineId?: string; name?: string }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>({ x: 40, y: 60 });
  return (
    <MachineRowMenu machineId={machineId} name={name} sessionCount={0} at={at} onClose={() => setAt(null)} />
  );
}

describe("MachineRowMenu -> machine settings", () => {
  /*
    The route to this page is a menu item (design 2026-08-28), and the menu is the row's right-click
    menu -- so the case starts with it open. Kept here rather than in `MachineRowMenu`'s own suite
    because what it proves is about the *dialog*: that it opens, and that it survives the menu
    content unmounting underneath it.

    `MachineSettingsDialog` is mounted beside the menu rather than stubbed, so this drives the real
    wiring end to end: the item writes the module-level dialog store, the React tree that rendered
    the click is torn down, and the dialog -- which is not part of it -- paints anyway. That
    independence is why the open state lives in a store outside the menu content (owner, 2026-10-20:
    machine settings is a dialog again).
  */
  it("opens machine settings, and the dialog outlives the menu", async () => {
    resetMachineSettingsDialog();
    const store = seed();
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <OpenMenu />
        <MachineSettingsDialog />
      </AppProvider>,
    );
    await userEvent.click(await screen.findByLabelText("settings for Studio"));
    expect(await screen.findByLabelText("machine settings sections")).toBeTruthy();
    // Landed on General, which carries the folders (design 2026-09-02).
    expect(screen.getByText("The folders you work in on Studio.")).toBeTruthy();
    // The menu itself is gone - which is the point.
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

/**
 * The detected list is a dialog (design 2026-09-02), so every case that used to click a row's Add on
 * the page opens it first. The title is the assertion that it opened rather than the button merely
 * toggling state.
 */
async function openDetected() {
  await userEvent.click(screen.getByText("Select from detected…"));
  await screen.findByText("Detected folders on Studio");
}

describe("MachineSettingsPage - the rail", () => {
  it("lists Node.js before Providers and lands on General", () => {
    renderModal(seed(), stubController());
    const rail = screen.getByLabelText("machine settings sections");
    expect(within(rail).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Daemon", "Sandbox", "General", "Permissions", "Node runtime", "Providers", "Prompt enhancement", "Computer use", "View",
    ]);
    expect(within(rail).getByRole("button", { name: "General" }).getAttribute("aria-current")).toBe("page");
    expect(within(rail).queryByRole("button", { name: "Local folders" })).toBeNull();
  });

  /** Remote workspaces off: Permissions is who *else* may use the machine, so it goes with them. */
  it("leaves Permissions out while remote workspaces are off", () => {
    renderModal(seed({ remote: false }), stubController());
    const rail = screen.getByLabelText("machine settings sections");
    expect(within(rail).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Daemon", "Sandbox", "General", "Node runtime", "Providers", "Prompt enhancement", "Computer use", "View",
    ]);
  });

  it("adds Daemon and Sandbox for the local machine", () => {
    const store = seed();
    store.getState().setMachines([{ machineId: "m-local", name: "This machine", online: true, capabilities: [], lastSeenAt: "" }], "local");
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <MachineSettingsPage route={{ page: "machine", machineId: "local", machineName: "This machine", section: "daemon", nonce: 1 }} />
      </AppProvider>,
    );
    const rail = screen.getByLabelText("machine settings sections");
    expect(within(rail).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Daemon", "Sandbox", "General", "Permissions", "Node runtime", "Providers", "Prompt enhancement", "Computer use", "View",
    ]);
    expect(within(rail).getByRole("button", { name: "Daemon" }).getAttribute("aria-current")).toBe("page");
  });

  it("puts the machine's name and its folders on the one General page", () => {
    renderModal(seed({ projects: [project()] }), stubController());
    expect(screen.getByLabelText("machine name")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Local folders" })).toBeTruthy();
    expect(screen.getByText("C:/work/cadre")).toBeTruthy();
  });

  /**
   * Which Node a machine's daemon runs plugin services with is a page of **every** machine's settings
   * (design 2026-09-07 §D2) -- this box's included. It used to be on a remote machine's General page
   * and, for this box, in the app dialog alone, which was one setting with two homes chosen by a
   * "which box is this" heuristic. `seed()` files the machine in the *local* context, so this is the
   * case that used to render nothing.
   */
  it("puts Node.js on its own page, for this box as for any other", async () => {
    const controller = stubController();
    render(
      <AppProvider value={{ store: seed({ projects: [project()] }), controller }}>
        <MachineSettingsPage
          route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "node", nonce: 1 }}
        />
      </AppProvider>,
    );
    expect(await screen.findByTestId("node-runtime-settings")).toBeTruthy();
    expect(controller.readMachineNode).toHaveBeenCalledWith("m-1");
    // And General no longer carries a copy: one setting, one page.
    cleanup();
    renderModal(seed({ projects: [project()] }), stubController());
    expect(screen.getByLabelText("machine name")).toBeTruthy();
    expect(screen.queryByTestId("node-runtime-settings")).toBeNull();
  });
});

describe("MachineSettingsPage - local folders", () => {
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

  /*
    **Detected folders are not on the page.** They were, capped at six, and the cap was an admission
    that they did not belong there. The path appears only once the dialog is open.
  */
  it("keeps detected folders off the page until asked, then adds one and drops it from the list", async () => {
    const controller = stubController();
    const store = seed({ sessions: [session()] });
    renderModal(store, controller);
    expect(screen.queryByText("D:/scratch/api")).toBeNull();
    expect(screen.queryByLabelText("register D:/scratch/api")).toBeNull();

    await openDetected();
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
    // The dialog is still open -- several folders can be added in one visit -- and says the list
    // has run out rather than closing under the reader.
    expect(screen.getByText("Detected folders on Studio")).toBeTruthy();
    expect(screen.getByText("Every folder with a session in it is already registered.")).toBeTruthy();
  });

  it("disables the detected button, and says why on the page, when nothing is detected", () => {
    renderModal(seed(), stubController());
    const button = screen.getByText("Select from detected…").closest("button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // Visible text, not a `title`: a disabled button takes no focus, so a tooltip alone would leave
    // a keyboard reader with a grey control and no sentence.
    expect(screen.getByText(/Every folder with a session in it is already registered\./)).toBeTruthy();
  });

  /*
    The three controls the dialog adds over the list it replaced, driven end to end: the filter
    narrows by path, the sort re-orders, the grouping puts a heading per drive. `arrangeDetected` is
    tested on its own; this is the wiring from the controls to it.
  */
  it("filters, sorts and groups the detected folders", async () => {
    const store = seed({
      sessions: [
        session({ sessionId: "s-1", cwd: "D:/scratch/api", startedAt: "2026-06-01T00:00:00.000Z" }),
        session({ sessionId: "s-2", cwd: "D:/scratch/api", startedAt: "2026-06-01T00:00:00.000Z" }),
        session({ sessionId: "s-3", cwd: "C:/Users/admin", startedAt: "2026-06-20T00:00:00.000Z" }),
      ],
    });
    renderModal(store, stubController());
    await openDetected();

    const dialog = screen.getByRole("dialog");
    const rows = () => within(dialog).getAllByLabelText(/^register /).map((b) => b.getAttribute("aria-label"));
    // Grouped by location by default: `C:` before `D:` whatever the counts, each with its heading.
    expect(within(dialog).getByRole("heading", { name: /^C:/ })).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: /^D:/ })).toBeTruthy();
    expect(rows()).toEqual(["register C:/Users/admin", "register D:/scratch/api"]);

    const user = userEvent.setup();
    await pickOption(user, within(dialog).getByLabelText("group detected folders"), "No grouping");
    // Busiest first once the groups are gone.
    expect(rows()).toEqual(["register D:/scratch/api", "register C:/Users/admin"]);
    await pickOption(user, within(dialog).getByLabelText("sort detected folders"), "Last used");
    expect(rows()).toEqual(["register C:/Users/admin", "register D:/scratch/api"]);

    await userEvent.type(within(dialog).getByLabelText("filter detected folders"), "scratch");
    expect(rows()).toEqual(["register D:/scratch/api"]);
    await userEvent.type(within(dialog).getByLabelText("filter detected folders"), "-nowhere");
    expect(within(dialog).getByText("Nothing detected matches “scratch-nowhere”.")).toBeTruthy();

    await userEvent.click(within(dialog).getByText("Done"));
    await waitFor(() => expect(screen.queryByText("Detected folders on Studio")).toBeNull());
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

    await openDetected();
    const add = () => screen.getByLabelText("register D:/scratch/api") as HTMLButtonElement;
    await userEvent.click(add());
    await waitFor(() => expect(add().disabled).toBe(true));
    // Back to the page for Browse: the dialog is modal, and the in-flight add outlives closing it.
    await userEvent.click(screen.getByText("Done"));
    await waitFor(() => expect(screen.queryByText("Detected folders on Studio")).toBeNull());

    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse Studio");
    await userEvent.click(screen.getByText("Select"));

    release();
    await openDetected();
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
    await screen.findByText("Browse Studio");
    await userEvent.click(screen.getByText("Select"));
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/home/u"));
  });

  it("says so rather than re-adding a folder that is already registered", async () => {
    const controller = stubController();
    // Same folder, spelled the other way: the guard compares through `normalizePath`.
    renderModal(seed({ projects: [project({ path: "/home/U/" })] }), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse Studio");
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
    await screen.findByText("Browse Studio");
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
    await screen.findByText("Browse Studio");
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
    await screen.findByText("Browse Studio");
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
    await screen.findByText("Browse Studio");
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
    await screen.findByText("Browse Studio");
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
    await screen.findByText("Browse Studio");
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
 * The Providers page — one tab per agent, each carrying how it authenticates and what that gets you.
 *
 * Every case below reads through the controller rather than off the machine roster, because that is
 * what the component does: the roster's copy arrives once per connection and would not move after a
 * write, so the surface doing the editing cannot be the one reading a boot-time snapshot.
 */
describe.skip("MachineSettingsPage - providers (legacy pre-list UI)", () => {
  const withProviders = (over: Partial<Controller> = {}) =>
    stubController({ readMachineProviders: vi.fn(async () => snapshot()), ...over });

  it("offers the Providers group from the rail, under that name", async () => {
    renderModal(seed(), withProviders());
    const rail = screen.getByLabelText("machine settings sections");
    // Still named in the rail, and still the way in -- but as a heading over three entries rather
    // than a page of its own, so it is a label rather than a button.
    expect(within(rail).getByText("Agents").tagName).not.toBe("BUTTON");
    await selectProvider("Claude");
    expect(await screen.findByText("How Studio signs in to each agent, and which models it can start them with.")).toBeTruthy();
  });

  it("shows what the vendor's own CLI is signed in as, with no way to change it here", async () => {
    renderProviders(seed(), withProviders());
    expect(await screen.findByText("a@example.com")).toBeTruthy();
    expect(screen.getByText("Acme")).toBeTruthy();
    // The path, with the promise attached to it: this card is a display of a file CADRE reads.
    expect(screen.getByText("Read from /home/u/.claude.json — CADRE never writes it.")).toBeTruthy();
    // And nothing editable belongs to it: the account has no field, no button and no control.
    expect(screen.queryByLabelText("Signed in as")).toBeNull();
  });

  it("nests one entry per agent under Providers in the rail, each its own page", async () => {
    renderModal(seed(), withProviders());
    const rail = screen.getByLabelText("machine settings sections");
    // The group is a heading rather than a page of its own: "Agents" names three pages, and a
    // parent that is also a destination has to invent a fourth thing to show.
    const group = within(rail).getByRole("group", { name: "Agents" });
    expect(
      within(group)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Claude", "Codex", "Gemini Experimental"]);

    const codex = await selectProvider("Codex");
    expect(codex.getAttribute("aria-current")).toBe("page");
    // Exactly one, which is what makes the rail's selection legible at all.
    expect(within(rail).getAllByRole("button").filter((b) => b.getAttribute("aria-current") === "page")).toHaveLength(1);
    // …and the page that arrived is Codex's, not a page holding all three.
    expect(await screen.findByLabelText("how Codex sessions authenticate")).toBeTruthy();
    expect(screen.queryByLabelText("how Claude sessions authenticate")).toBeNull();
  });

  it("asks the machine once, however many agent pages are visited", async () => {
    const controller = withProviders();
    renderModal(seed(), controller);
    await selectProvider("Claude");
    await screen.findByLabelText("how Claude sessions authenticate");
    await selectProvider("Codex");
    await selectProvider("Gemini");
    // One command per machine, not one per page. The tab strip this replaced got that for free;
    // three separately-mounted pages would not, and three daemon round trips to read one file is
    // the regression a nested rail invites.
    expect((controller.readMachineProviders as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  /*
    A `vendor` on a route that is not asking for Providers is ignored.

    The route can carry one alongside any section -- `{ section: "general", vendor: "gemini" }` is a
    legal object, because `vendor` is optional rather than tied to the section by the type. Adopting
    it there would park a selection nobody can see, which surfaces later as the rail landing on
    Gemini the first time it is clicked into Providers.

    Nothing constructs such a route today. This is here so that the doc comment saying `vendor` is
    meaningless outside Providers is enforced rather than merely asserted, and it fails if the
    adoption is written as a bare `if (route.vendor !== undefined)`.
  */
  it("ignores a vendor named on a route that did not ask for Providers", async () => {
    const store = seed();
    const controller = withProviders();

    /*
      Opened on folders, carrying a vendor the section has no use for. The route type allows it --
      `vendor` is optional rather than tied to the section -- so this is a legal object nothing
      currently builds.
    */
    const { rerender } = render(
      <AppProvider value={{ store, controller }}>
        <MachineSettingsPage
          route={{
            page: "machine", machineId: "m-1", machineName: "Studio",
            section: "general", vendor: "gemini", nonce: 1,
          }}
        />
      </AppProvider>,
    );
    expect(await screen.findByText("The folders you work in on Studio.")).toBeTruthy();

    /*
      Then a second caller asks for Providers **without naming an agent**, which means "wherever I
      was". Where it was is Claude, the default, because the first route's `gemini` was for a section
      that does not have agents -- it must never have been adopted.

      This is the assertion that distinguishes the two implementations. A bare
      `if (route.vendor !== undefined)` parks `gemini` on the first render, and this second route,
      naming no vendor, leaves it there: the rail opens on Gemini having been asked for neither.
    */
    rerender(
      <AppProvider value={{ store, controller }}>
        <MachineSettingsPage
          route={{
            page: "machine", machineId: "m-1", machineName: "Studio",
            section: "providers", nonce: 2,
          }}
        />
      </AppProvider>,
    );
    expect(await screen.findByLabelText("how Claude sessions authenticate")).toBeTruthy();
    expect(screen.queryByLabelText("how Gemini sessions authenticate")).toBeNull();
  });

  it("offers every agent the same three ways to authenticate, in the order file / OAuth / CADRE", async () => {
    renderProviders(seed(), withProviders());
    const claudeModes = await screen.findByLabelText("how Claude sessions authenticate");
    const labels = [...claudeModes.querySelectorAll("input[type=radio]")].map(
      (input) => (input as HTMLInputElement).value,
    );
    // The order the user asked for, and it is not the enum's: the file is what most machines are
    // already configured by, so it leads.
    expect(labels).toEqual(["settings-file", "cli", "profile"]);
    expect(claudeModes.textContent).toContain("Settings file");
    expect(claudeModes.textContent).toContain("OAuth / CLI login");
    expect(claudeModes.textContent).toContain("CADRE config");

    await selectProvider("Codex");
    const codexModes = screen.getByLabelText("how Codex sessions authenticate");
    expect(codexModes.querySelectorAll("input[type=radio]")).toHaveLength(3);
    expect((codexModes.querySelector("input[value='settings-file']") as HTMLInputElement).disabled).toBe(false);
  });

  it("refuses the settings-file choice for Gemini, with the reason on the row", async () => {
    renderProviders(seed(), withProviders());
    await selectProvider("Gemini");
    const modes = await screen.findByLabelText("how Gemini sessions authenticate");
    const file = modes.querySelector("input[value='settings-file']") as HTMLInputElement;
    // Offered and refused, never hidden: a mode absent from one agent's list and present on the
    // others reads as a bug, and a mode that is present and does nothing is worse than both.
    expect(file.disabled).toBe(true);
    expect(modes.textContent).toContain("CADRE reads none of Gemini's own configuration");
  });

  it("writes the settings-file mode the moment it is chosen", async () => {
    const controller = withProviders({ writeMachineProviders: vi.fn(async () => snapshot()) });
    renderProviders(seed(), controller);
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    await userEvent.click(modes.querySelector("input[value='settings-file']") as HTMLInputElement);
    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    const [, vendor, config] = (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(vendor).toBe("claude");
    expect((config as { mode: string }).mode).toBe("settings-file");
  });

  it("files the CLI's alias under the model the CLI says it runs, on one row", async () => {
    renderProviders(seed(), withProviders());
    // The CLI says its `sonnet` runs `claude-sonnet-5`: one row, called by that, named by the CLI.
    expect(await screen.findByText("Sonnet")).toBeTruthy();
    // Printed as the alias and what it runs, so the name a person knows the model by is on the row.
    expect(screen.getByText("sonnet → claude-sonnet-5")).toBeTruthy();
    // The alias is not a row of its own, and neither is the 1M variant.
    expect(screen.queryByText("sonnet")).toBeNull();
    expect(screen.queryByText("claude-opus-5[1m]")).toBeNull();
    expect(screen.getByText("claude-opus-5")).toBeTruthy();
    // Opus 5 has native 1M context, so an old suffix adds no variant badge.
    expect(screen.queryByText("1M")).toBeNull();
    // Nothing here is editable: these are statements rather than settings.
    for (const id of ["sonnet", "claude-sonnet-5"]) {
      expect(screen.queryByLabelText(`remove ${id} from Claude`)).toBeNull();
    }
  });

  /** CADRE keeps no model table, so no row is CADRE's own and there is no "Built-in" source. */
  it("lists only what a source reported, with no Built-in source at all", async () => {
    renderProviders(seed(), withProviders());
    expect(await screen.findByText("Sonnet")).toBeTruthy();
    expect(screen.queryByText("Built-in")).toBeNull();
    expect(screen.queryByText("Opus 5.5")).toBeNull();
    expect(document.querySelectorAll('[data-model-tag="builtin"]')).toHaveLength(0);
  });

  /**
   * **#1373, as the owner settled it.** An aggregating proxy serves GPT to Claude and the proxy
   * translates, so the row is listed — badged as another vendor's — and a person who does not want
   * it hides it here, per machine, and gets it back from the Hidden list.
   */
  it("badges an endpoint's cross-vendor model, hides it per machine, and restores it", async () => {
    const proxied: MachineModel[] = [
      // The CLI's `sonnet` runs `claude-sonnet-5`, which the endpoint lists too: one row, the CLI's
      // model, so no Hide on it.
      ...MODELS.map((entry) => (entry.id === "sonnet" ? { ...entry, origin: "cli" as const } : entry)),
      model({ vendor: "claude", id: "claude-sonnet-5", origin: "endpoint" }),
      model({ vendor: "claude", id: "claude-fable-5-1", origin: "endpoint" }),
      model({ vendor: "claude", id: "gpt-5", origin: "endpoint" }),
      model({ vendor: "claude", id: "kimi-k3", origin: "endpoint" }),
    ];
    const store = seed();
    renderProviders(store, withProviders({ readMachineProviders: vi.fn(async () => snapshot({ models: proxied })) }));
    expect(await screen.findByText("gpt-5")).toBeTruthy();
    // Another vendor's id says so; this engine's own and the CLI's rows wear no such badge.
    expect(document.querySelector('[data-model-family="codex"]')?.textContent).toBe("OpenAI");
    expect(document.querySelector('[data-model-family="other"]')?.textContent).toBe("Other");
    expect(document.querySelectorAll("[data-model-family]")).toHaveLength(2);
    // Hide is offered on rows only the endpoint lists: not on one the CLI also reports.
    expect(screen.queryByLabelText("hide claude-sonnet-5 from Claude's model menus")).toBeNull();
    expect(screen.getByLabelText("hide claude-fable-5-1 from Claude's model menus")).toBeTruthy();
    await userEvent.click(screen.getByLabelText("hide gpt-5 from Claude's model menus"));
    expect(store.getState().hiddenModels).toEqual({ "m-1": { claude: ["gpt-5"] } });
    const hidden = screen.getByTestId("hidden-models-claude");
    expect(within(hidden).getByText("Hidden (1)")).toBeTruthy();
    expect(within(hidden).getByText("gpt-5")).toBeTruthy();
    // Gone from the list itself.
    expect(screen.getAllByText("gpt-5")).toHaveLength(1);
    await userEvent.click(within(hidden).getByLabelText("restore gpt-5 to Claude's model menus"));
    expect(store.getState().hiddenModels).toEqual({});
    expect(screen.queryByTestId("hidden-models-claude")).toBeNull();
    expect(screen.getByLabelText("hide gpt-5 from Claude's model menus")).toBeTruthy();
  });

  it("tells a harvest that ran and failed apart from one that never ran", async () => {
    renderProviders(seed(), withProviders());
    // Claude's timed out. Rendering that as "Nothing harvested yet" was the lie this page stops
    // telling — it sends the reader off to start a session that has already been started.
    expect(await screen.findByText(/got no answer in time/)).toBeTruthy();
    expect(screen.getByText(/initialize did not answer in 5s/)).toBeTruthy();
    expect(screen.queryByText(/Nothing harvested yet\. Claude/)).toBeNull();

    // Codex is absent from the array, which is the other statement: nothing has been attempted.
    await selectProvider("Codex");
    expect(screen.getByText(/Nothing harvested yet\. Codex reports its models/)).toBeTruthy();
  });

  it("says a daemon that reports no harvest state at all does not know, rather than guessing", async () => {
    renderProviders(
      seed(),
      withProviders({ readMachineProviders: vi.fn(async () => snapshot({ harvest: undefined })) }),
    );
    expect(await screen.findByText(/does not say whether it has read Claude's list/)).toBeTruthy();
  });

  it("says Gemini's list can never be read, and that CADRE reads none of its configuration", async () => {
    renderProviders(seed(), withProviders());
    await selectProvider("Gemini");
    // From the wire's `unsupported` outcome rather than from a hardcoded client-side set.
    expect(screen.getByText(/CADRE cannot read Gemini's model list/)).toBeTruthy();
    expect(screen.queryByText(/Nothing harvested yet\. Gemini/)).toBeNull();
    // And the auth card says CADRE looked at nothing, not that it looked and found nothing. The
    // same fact is said twice on this page and the two sentences must not be interchangeable: this
    // one is about the display, the one on the disabled `settings-file` row is about the injection.
    expect(screen.getByText(/own configuration, so there is nothing to show here/)).toBeTruthy();
    expect(screen.getByText(/own configuration, so there is no file to take credentials from/)).toBeTruthy();
    // The custom id it does have is listed, because that is the only route to a gemini model.
    expect(screen.getByLabelText("remove gemini-3-pro from Gemini")).toBeTruthy();
  });

  /** #752: Claude and Codex are the alpha's agents, and Gemini's own page says so beside a chip. */
  it("labels Gemini experimental on its own page, and on neither of the others", async () => {
    renderProviders(seed(), withProviders());
    await selectProvider("Gemini");
    expect(await screen.findByText(/Gemini support is experimental in this alpha/)).toBeTruthy();
    await selectProvider("Claude");
    await waitFor(() => expect(screen.queryByText(/support is experimental in this alpha/)).toBeNull());
  });

  it("never claims a listed id will work", async () => {
    renderProviders(seed(), withProviders());
    // Measured: under a proxy base URL, a *harvested* `sonnet` was rejected while a floor
    // `claude-fable-5` worked. And `set_model` answers success for an id that does not exist, so a
    // wrong pick surfaces only when a turn runs.
    expect(await screen.findByText(/An id can still be refused when a turn runs/)).toBeTruthy();
  });

  it("adds a profile, sends its token once, and never renders one back", async () => {
    const controller = withProviders({
      writeMachineProviders: vi.fn(async () =>
        snapshot({
          providers: PROVIDERS.map((p) =>
            p.vendor === "claude"
              ? { ...p, profiles: [{ id: "p-new", name: "Work proxy", baseUrl: "https://x/v1", hasToken: true, models: ["claude-fable-5"] }] }
              : p,
          ),
        }),
      ),
    });
    renderProviders(seed(), controller);
    // The form is behind a disclosure, so the models half of the page is not pushed below the fold.
    await userEvent.click(await screen.findByLabelText("show the form for adding a Claude profile"));
    await userEvent.type(await screen.findByLabelText("Name"), "Work proxy");
    // A visible label, not a placeholder that vanishes once the field is filled.
    expect(screen.getByLabelText("Base URL").closest("label")?.textContent).toContain("Base URL");
    await userEvent.type(screen.getByLabelText("Base URL"), "https://x/v1");
    const token = screen.getByLabelText("Token") as HTMLInputElement;
    // The one field on the page that takes a secret, and it is masked.
    expect(token.type).toBe("password");
    await userEvent.type(token, "sk-secret");
    await userEvent.type(screen.getByLabelText("Model ids"), "claude-fable-5");
    await userEvent.click(screen.getByLabelText("add a Claude profile"));

    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    const [, vendor, config] = (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(vendor).toBe("claude");
    expect(config.profiles[0].token).toBe("sk-secret");
    expect(config.profiles[0].models).toEqual(["claude-fable-5"]);
    // The answer carries `hasToken` and no token, so nothing on screen can be the secret.
    expect(await screen.findByText("token stored")).toBeTruthy();
    expect(document.body.textContent).not.toContain("sk-secret");
  });

  it("resends the profile list without tokens when only the mode changes", async () => {
    // The reason `ProviderProfileInput.token` is optional at all: this client has never held the
    // secret, so a mode change has to be able to send the profiles back without erasing them.
    const controller = withProviders({ writeMachineProviders: vi.fn(async () => snapshot()) });
    renderProviders(seed(), controller);
    await selectProvider("Codex");
    await userEvent.click(screen.getByRole("radio", { name: /OAuth \/ CLI login/ }));
    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    const [, , config] = (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(config.mode).toBe("cli");
    expect(config.profiles).toHaveLength(1);
    expect(config.profiles[0].token).toBeUndefined();
  });

  it("picks a profile in the same write that picks profile mode", async () => {
    /*
      Reachable and easy: add the first profile while still on CLI login, then choose "CADRE
      config". Without this the machine stores a mode pointing at nothing, which is a state nobody
      asked for and the page can only render as emptiness. (Raised by an independent review.)
    */
    const oneProfile = PROVIDERS.map((p) =>
      p.vendor === "claude"
        ? { ...p, mode: "cli" as const, activeProfileId: undefined, profiles: [{ id: "p9", name: "Proxy", hasToken: true, models: [] }] }
        : p,
    );
    const controller = withProviders({
      readMachineProviders: vi.fn(async () => snapshot({ providers: oneProfile })),
      writeMachineProviders: vi.fn(async () => snapshot({ providers: oneProfile })),
    });
    renderProviders(seed(), controller);
    await userEvent.click(await screen.findByRole("radio", { name: /CADRE config/ }));
    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    const [, , config] = (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(config.mode).toBe("profile");
    expect(config.activeProfileId).toBe("p9");
  });

  it("lets a user pin the complete id even though a row is already called that", async () => {
    /*
      `claude-sonnet-5` is what this page *calls* the row the vendor advertised as `sonnet`. Pinning
      it as a custom id is exactly what somebody wants — an alias is a pointer that can be repointed
      — so refusing it as a duplicate refuses the feature. Checked against advertised strings only.
      (Raised by an independent review, which was right that the first version refused it.)
    */
    const ADVERTISED = [
      model({ vendor: "claude", id: "sonnet", label: "Sonnet" }),
      model({ vendor: "claude", id: "claude-next-preview", source: "custom" }),
    ];
    const controller = withProviders({
      readMachineProviders: vi.fn(async () => snapshot({ models: ADVERTISED, harvest: [{ vendor: "claude", outcome: "ok" }] })),
      // The daemon's answer after the first add, so the second attempt runs against a real state
      // rather than against the default stub's empty list.
      writeMachineModels: vi.fn(async () => ({
        models: [...ADVERTISED, model({ vendor: "claude", id: "claude-sonnet-5", source: "custom" })],
        modelVersions: VERSIONS,
        modelDefaults: DEFAULTS,
      })),
    });
    renderProviders(seed(), controller);
    /*
      The row is displayed under the string the machine advertised (#454): nothing here corroborates
      `MODEL_ALIASES`' claim that `sonnet` *is* `claude-sonnet-5`, and on this machine's endpoint that
      table is wrong. The pin below is still the interesting half, and it is now the more obviously
      useful one — the complete id is a thing the page never claims, so typing it in is new intent by
      construction.
    */
    expect(await screen.findByText("sonnet")).toBeTruthy();
    expect(screen.queryByText("claude-sonnet-5")).toBeNull();
    await userEvent.type(screen.getByLabelText("add a Claude model id"), "claude-sonnet-5");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    // ...and the machine has still never advertised that string, so adding it is a real change.
    await waitFor(() =>
      // The trailing `undefined` is the machine default being *kept*: an id edit must not disturb it.
      expect(controller.writeMachineModels).toHaveBeenCalledWith("m-1", "claude", [{ id: "claude-next-preview" }, { id: "claude-sonnet-5" }], "v-claude-1", undefined),
    );
    // The string the vendor really sent is still refused, because the daemon would drop it.
    await userEvent.type(screen.getByLabelText("add a Claude model id"), "sonnet");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    expect(await screen.findByText("sonnet is already listed for Claude.")).toBeTruthy();
  });

  it("will not select profile mode for a vendor with no profile to point at", async () => {
    renderProviders(seed(), withProviders());
    const claudeModes = await screen.findByLabelText("how Claude sessions authenticate");
    const profileRadio = [...claudeModes.querySelectorAll("input[type=radio]")].at(-1) as HTMLInputElement;
    expect(profileRadio.disabled).toBe(true);
    expect(claudeModes.textContent).toContain("Add a profile below first.");
  });

  it("will not select profile mode for placeholder profiles without credentials", async () => {
    const placeholder = PROVIDERS.map((provider) =>
      provider.vendor === "claude"
        ? { ...provider, profiles: [{ id: "p-empty", name: "Claude", hasToken: false, models: [] }] }
        : provider,
    );
    const controller = withProviders({
      readMachineProviders: vi.fn(async () => snapshot({ providers: placeholder })),
    });
    renderProviders(seed(), controller);
    const claudeModes = await screen.findByLabelText("how Claude sessions authenticate");
    const profileRadio = [...claudeModes.querySelectorAll("input[type=radio]")].at(-1) as HTMLInputElement;
    expect(profileRadio.disabled).toBe(true);
    expect(claudeModes.textContent).toContain("Add a profile with an endpoint or token first.");
  });

  it("adds a model id by sending the whole custom list for that vendor", async () => {
    const controller = withProviders({
      writeMachineModels: vi.fn(async () => ({
        models: [...MODELS, model({ vendor: "claude", id: "claude-next-2", source: "custom" })],
        modelVersions: VERSIONS,
        modelDefaults: DEFAULTS,
      })),
    });
    renderProviders(seed(), controller);
    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "claude-next-2");
    // By accessible name, not by position: more than one button on this page reads "Add".
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    // The existing custom id travels with the new one: the command replaces, so sending only the new
    // one would delete the old.
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith("m-1", "claude", [{ id: "claude-next-preview" }, { id: "claude-next-2" }], "v-claude-1", undefined),
    );
    // Rendered from the daemon's answer rather than from what was sent — and the auth half survives
    // a models write rather than being blanked by it.
    expect(await screen.findByLabelText("remove claude-next-2 from Claude")).toBeTruthy();
    expect(screen.getByText("a@example.com")).toBeTruthy();
  });

  /**
   * **The machine default, from the page's side.**
   *
   * Three things at once, because they are one behaviour: the control lands on what the machine
   * stored, the value it sends is the **advertised** string rather than the complete id the row is
   * *called*, and the custom list rides along because `machine.models.write` replaces it on every
   * call — sending the default with an empty `ids` would delete every custom id on the machine.
   */
  it("sets the default model, sending the advertised id and the custom list with it", async () => {
    const controller = withProviders({
      readMachineProviders: vi.fn(async () => snapshot({ modelDefaults: [{ vendor: "claude", modelId: "sonnet" }] })),
      writeMachineModels: vi.fn(async () => ({ models: MODELS, modelVersions: VERSIONS, modelDefaults: DEFAULTS })),
    });
    renderProviders(seed(), controller);
    const picker = await screen.findByLabelText("the model Claude starts with on this machine");
    // What the machine stored, matched against the *advertised* string rather than the complete id
    // this page displays the row under. Read off the closed trigger, which is where a Radix select
    // renders the chosen row -- and the id is in that text, so this still fails if the control
    // lands on a different spelling.
    expect(picker.textContent).toBe("Sonnet \u2014 sonnet");

    await pickOption(userEvent.setup(), picker, /claude-opus-5\[1m]/);
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith(
        "m-1",
        "claude",
        [{ id: "claude-next-preview" }],
        "v-claude-1",
        "claude-opus-5[1m]",
      ),
    );
  });

  /** Choosing the first row is the *clear*, which is `""` and never `undefined` (that would keep). */
  it("clears the default with an empty string rather than by omitting it", async () => {
    const controller = withProviders({
      readMachineProviders: vi.fn(async () => snapshot({ modelDefaults: [{ vendor: "claude", modelId: "sonnet" }] })),
      writeMachineModels: vi.fn(async () => ({ models: MODELS, modelVersions: VERSIONS, modelDefaults: DEFAULTS })),
    });
    renderProviders(seed(), controller);
    const picker = await screen.findByLabelText("the model Claude starts with on this machine");
    await pickOption(userEvent.setup(), picker, "Let Claude decide");
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith(
        "m-1",
        "claude",
        [{ id: "claude-next-preview" }],
        "v-claude-1",
        "",
      ),
    );
  });

  /**
   * **A stored default spelled as one of a row's *other* advertised ids is that row.**
   *
   * Caught by looking at the first screenshot of this control rather than by a test: a live claude
   * advertises `sonnet`, `sonnet[1m]` and `claude-sonnet-5` for one model, and a default stored as
   * the third matched no option — so the page reported a perfectly serviceable id as "not offered
   * here any more", which is the opposite of true.
   */
  it("recognises a default stored under the 1M spelling the machine advertised", async () => {
    const controller = withProviders({
      readMachineProviders: vi.fn(async () =>
        snapshot({ modelDefaults: [{ vendor: "claude", modelId: "claude-opus-5[1m]" }] }),
      ),
    });
    renderProviders(seed(), controller);
    const picker = await screen.findByLabelText("the model Claude starts with on this machine");
    expect(screen.queryByText("claude-opus-5[1m] (not offered here any more)")).toBeNull();
    // The stored spelling *and* the row it belongs to: the Opus 5 row wearing that spelling.
    expect(picker.textContent).toBe("Opus 5 (1M) — claude-opus-5[1m]");
  });

  /**
   * A stored id nothing offers any more is **kept in the list and named as such**. Dropping it would
   * make the `select` fall to its first option, which reports the machine as set to something it is
   * not — and the next edit would then make that misreport true.
   */
  it("keeps a stored default the list no longer offers, rather than silently showing another row", async () => {
    const controller = withProviders({
      readMachineProviders: vi.fn(async () =>
        snapshot({ modelDefaults: [{ vendor: "claude", modelId: "claude-retired-3" }] }),
      ),
    });
    renderProviders(seed(), controller);
    const picker = await screen.findByLabelText("the model Claude starts with on this machine");
    expect(picker.textContent).toBe("claude-retired-3 (not offered here any more)");
  });

  /**
   * `default` is CADRE's sentinel rather than a model, and the empty row already means it. Offering
   * it twice would let somebody "choose" a default that stores nothing and reads back as the other
   * row — a control with two spellings of one state.
   */
  it("does not offer the sentinel as a machine default", async () => {
    renderProviders(seed(), withProviders());
    const picker = await screen.findByLabelText("the model Claude starts with on this machine");
    // With nothing stored it sits on the row that says the vendor decides -- read off the trigger,
    // because that row's value is a sentinel this component owns and never leaves it.
    expect(picker.textContent).toBe("Let Claude decide");

    // The menu is opened to enumerate it: a Radix select has rows only while it is open. Every row
    // names the id it sends, so the sentinel would be visible as one of them.
    await userEvent.setup().click(picker);
    const offered = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(offered).not.toContain("Default — default");
    expect(offered.filter((text) => text?.endsWith("default"))).toEqual([]);
  });

  it("removes a model id by sending the list without it", async () => {
    const controller = withProviders({
      writeMachineModels: vi.fn(async () => ({ models: MODELS, modelVersions: VERSIONS, modelDefaults: DEFAULTS })),
    });
    renderProviders(seed(), controller);
    await userEvent.click(await screen.findByLabelText("remove claude-next-preview from Claude"));
    await waitFor(() =>
      // Again `undefined`: removing an id is not a statement about the default.
      expect(controller.writeMachineModels).toHaveBeenCalledWith("m-1", "claude", [], "v-claude-1", undefined),
    );
  });

  /**
   * **A name typed into the add form reaches the write, and the row wears it.**
   *
   * The defect this closes: a harvested model arrives with a `label` a picker shows and a
   * hand-added id had none, so `claude-fable-5-1` rendered as a bare slug beside "Sonnet 5".
   */
  it("adds a custom model under the name it was given, and shows the name beside the id", async () => {
    const named = model({
      vendor: "claude",
      id: "claude-fable-5-1",
      label: "Fable 5.1",
      source: "custom",
    });
    const controller = withProviders({
      writeMachineModels: vi.fn(async () => ({
        models: [...MODELS, named],
        modelVersions: VERSIONS,
        modelDefaults: DEFAULTS,
      })),
    });
    renderProviders(seed(), controller);
    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "claude-fable-5-1");
    await userEvent.type(screen.getByLabelText("what to call this Claude model"), "Fable 5.1");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith(
        "m-1",
        "claude",
        // The existing custom row keeps its shape, and the new one carries its name.
        [{ id: "claude-next-preview" }, { id: "claude-fable-5-1", name: "Fable 5.1" }],
        "v-claude-1",
        undefined,
      ),
    );
    // And the answer renders as a name with the id beside it, exactly like an offered row.
    expect(await screen.findByText("Fable 5.1")).toBeTruthy();
    expect(screen.getByText("claude-fable-5-1")).toBeTruthy();
  });

  /**
   * **A name is optional**, and leaving it blank writes no name rather than an empty one.
   *
   * Requiring one would make this form refuse a paste, which is how most ids arrive.
   */
  it("adds a custom model with no name when none was typed", async () => {
    const controller = withProviders();
    renderProviders(seed(), controller);
    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "glm-5.3");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith(
        "m-1",
        "claude",
        [{ id: "claude-next-preview" }, { id: "glm-5.3" }],
        "v-claude-1",
        undefined,
      ),
    );
  });

  /**
   * **Every other write carries the names too** — the case a list of bare ids would silently
   * destroy, since `machine.models.write` replaces the whole list on every call.
   */
  it("keeps the other rows' names when one is removed", async () => {
    const named = model({
      vendor: "claude",
      id: "claude-fable-5-1",
      label: "Fable 5.1",
      source: "custom",
    });
    const doomed = model({ vendor: "claude", id: "glm-5.3", source: "custom" });
    const controller = withProviders({
      readMachineProviders: vi.fn(async () =>
        snapshot({ models: [...MODELS, named, doomed] }),
      ),
    });
    renderProviders(seed(), controller);
    await userEvent.click(await screen.findByLabelText("remove glm-5.3 from Claude"));
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith(
        "m-1",
        "claude",
        [{ id: "claude-next-preview" }, { id: "claude-fable-5-1", name: "Fable 5.1" }],
        "v-claude-1",
        undefined,
      ),
    );
  });

  it("says so rather than re-adding an id that is already listed, in any of the three groups", async () => {
    const controller = withProviders();
    renderProviders(seed(), controller);
    // An id the CLI already reports: the daemon would drop it, so the add would look like a change
    // that silently did nothing.
    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "sonnet");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    expect(await screen.findByText("sonnet is already listed for Claude.")).toBeTruthy();
    expect(controller.writeMachineModels).not.toHaveBeenCalled();
  });

  /**
   * **Which binary, and which build** — the block the page could not render at all before.
   *
   * `CADRE_CLAUDE_PATH` outranks the `PATH` search and `claude` updates itself in place, so neither
   * half is something a reader can work out from anywhere else on this page.
   */
  it("names the executable this machine would launch, and its version", async () => {
    const controller = withProviders({
      readMachineProviders: vi.fn(async () =>
        snapshot({
          providers: PROVIDERS.map((provider) =>
            provider.vendor === "claude"
              ? {
                  ...provider,
                  executable: {
                    path: "/home/u/.npm/bin/claude",
                    version: "2.1.218",
                    raw: "2.1.218 (Claude Code)",
                  },
                }
              : provider,
          ),
        }),
      ),
    });
    renderProviders(seed(), controller);
    expect(await screen.findByText("/home/u/.npm/bin/claude")).toBeTruthy();
    expect(screen.getByText("v2.1.218")).toBeTruthy();
    // The full banner remains on hover without repeating the same version in another row.
    expect(screen.getByTitle("2.1.218 (Claude Code)").textContent).toBe("v2.1.218");
    expect(screen.queryByText("2.1.218 (Claude Code)")).toBeNull();
  });

  /**
   * **A vendor that is not installed is said, not hidden** — with the resolver's own sentence,
   * which names what was looked for and the two fixes. `VendorUnavailable`'s argument.
   */
  it("says when the vendor could not be found, with the daemon's own reason", async () => {
    const controller = withProviders({
      readMachineProviders: vi.fn(async () =>
        snapshot({
          providers: PROVIDERS.map((provider) =>
            provider.vendor === "claude"
              ? {
                  ...provider,
                  executable: { detail: "CADRE cannot find claude: set CADRE_CLAUDE_PATH" },
                }
              : provider,
          ),
        }),
      ),
    });
    renderProviders(seed(), controller);
    expect(await screen.findByText("CADRE could not find Claude on this machine.")).toBeTruthy();
    expect(screen.getByText("CADRE cannot find claude: set CADRE_CLAUDE_PATH")).toBeTruthy();
  });

  /**
   * **An older daemon renders nothing**, rather than a row claiming the machine has no `claude`.
   *
   * The field's absence means "this daemon does not report it", and guessing there would put a
   * wrong statement about the machine on the page.
   */
  it("renders no command block at all against a daemon that does not report one", async () => {
    const controller = withProviders();
    renderProviders(seed(), controller);
    // The page has loaded — the auth block below it is on screen.
    expect(await screen.findByText("Authentication")).toBeTruthy();
    expect(screen.queryByText("Command")).toBeNull();
  });

  it("reports a read that failed, and re-reads on retry", async () => {
    const readMachineProviders = vi
      .fn<[string], Promise<MachineProvidersSnapshot>>()
      .mockRejectedValueOnce(new Error("machine.providers.read m-1 timeout"))
      .mockResolvedValueOnce(snapshot());
    renderProviders(seed(), stubController({ readMachineProviders } as unknown as Partial<Controller>));
    expect(await screen.findByText(/machine\.providers\.read m-1 timeout/)).toBeTruthy();
    // The hint is the likeliest cause and the one the timeout cannot distinguish itself: a daemon
    // older than the command answers nothing at all.
    expect(screen.getByText(/A daemon older than this feature does not answer/)).toBeTruthy();
    await userEvent.click(screen.getByText("Try again"));
    expect(await screen.findByText("Sonnet")).toBeTruthy();
    expect(readMachineProviders).toHaveBeenCalledTimes(2);
  });

  it("reports a write that failed and keeps the list it had", async () => {
    const controller = withProviders({
      writeMachineModels: vi.fn(async () => {
        throw new Error("owner role is required");
      }),
    });
    renderProviders(seed(), controller);
    await userEvent.click(await screen.findByLabelText("remove claude-next-preview from Claude"));
    expect(await screen.findByText("The change was not saved: owner role is required")).toBeTruthy();
    // Not optimistic: the row is still there, because the daemon never confirmed it was gone.
    expect(screen.getByLabelText("remove claude-next-preview from Claude")).toBeTruthy();
  });

  /**
   * **#370, from the page's side.** A refused write must leave the page able to try again.
   *
   * The daemon refuses a replace computed from a list somebody else has moved. If the page kept the
   * list — and with it the token — that refusal was about, every retry would carry the same stale
   * token and be refused again: the user would be locked out of a setting by a race they have
   * already lost. So a failed write re-reads, and the second attempt carries the token the machine
   * answered with.
   */
  it("re-reads after a refused write, so the next attempt is not built on the list that was refused", async () => {
    const moved = [...MODELS, model({ vendor: "claude", id: "somebody-elses", source: "custom" })];
    const readMachineProviders = vi
      .fn<[string], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot())
      // What the machine really holds: another editor's id, under a token this page never had.
      .mockResolvedValue(
        snapshot({ models: moved, modelVersions: [{ vendor: "claude", version: "v-claude-2" }] }),
      );
    const controller = withProviders({
      readMachineProviders,
      writeMachineModels: vi.fn(async () => {
        throw new Error("this machine's model list changed while you were editing it");
      }),
    });
    renderProviders(seed(), controller);

    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "mine");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    expect(
      await screen.findByText(/The change was not saved: this machine's model list changed/),
    ).toBeTruthy();
    // The other editor's id is on screen, which is the whole point of the re-read: the refusal is
    // only actionable if the reader can see what they are now editing against.
    expect(await screen.findByLabelText("remove somebody-elses from Claude")).toBeTruthy();
    expect(readMachineProviders).toHaveBeenCalledTimes(2);

    // And the retry carries the *new* token, not the one that was refused.
    await userEvent.type(screen.getByLabelText("add a Claude model id"), "mine");
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenLastCalledWith(
        "m-1",
        "claude",
        [{ id: "claude-next-preview" }, { id: "somebody-elses" }, { id: "mine" }],
        "v-claude-2",
        undefined,
      ),
    );
  });

  /**
   * **#419, from the page's side.** An auth write carries the token of what it is replacing.
   *
   * Without it the daemon writes unconditionally, and the second of two people configuring one
   * machine drops the first one's profile *and the credential in it* — which does not read as a lost
   * edit but as auth that stopped working. The token is the auth half's own, never the models one:
   * they describe two different files, and sending the wrong one would refuse a write nobody raced.
   */
  it("sends the auth token that came with the configuration it is replacing", async () => {
    const controller = withProviders({ writeMachineProviders: vi.fn(async () => snapshot()) });
    renderProviders(seed(), controller);
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    await userEvent.click(modes.querySelector("input[value='settings-file']") as HTMLInputElement);
    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    const [, , , expected] = (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(expected).toBe("v-claude-auth-1");
  });

  /**
   * And a refused auth change leaves the page able to try again — the models half's argument
   * (#370), applied to the write whose refusal costs a credential.
   */
  it("re-reads after a refused auth change, so the retry carries the token the machine answered with", async () => {
    const readMachineProviders = vi
      .fn<[string], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot())
      // What the machine really holds: somebody else's edit, under a token this page never had.
      .mockResolvedValue(
        snapshot({ providerVersions: [{ vendor: "claude", version: "v-claude-auth-2" }] }),
      );
    const controller = withProviders({
      readMachineProviders,
      writeMachineProviders: vi.fn(async () => {
        throw new Error("this machine's provider configuration changed while you were editing it");
      }),
    });
    renderProviders(seed(), controller);
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    await userEvent.click(modes.querySelector("input[value='settings-file']") as HTMLInputElement);
    expect(
      await screen.findByText(/That change was not saved: this machine's provider configuration changed/),
    ).toBeTruthy();
    await waitFor(() => expect(readMachineProviders).toHaveBeenCalledTimes(2));

    // The retry carries the *new* token, not the one that was refused — which is the whole point of
    // the re-read: a page holding the refused token would be refused for ever.
    const retry = await screen.findByLabelText("how Claude sessions authenticate");
    await userEvent.click(retry.querySelector("input[value='settings-file']") as HTMLInputElement);
    await waitFor(() =>
      expect(
        (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[3],
      ).toBe("v-claude-auth-2"),
    );
  });

  it("reports a refused auth change with the daemon's own sentence", async () => {
    const controller = withProviders({
      writeMachineProviders: vi.fn(async () => {
        throw new Error("only the machine's owner can change how it authenticates");
      }),
    });
    renderProviders(seed(), controller);
    await selectProvider("Codex");
    await userEvent.click(screen.getByRole("radio", { name: /OAuth \/ CLI login/ }));
    expect(
      await screen.findByText("That change was not saved: only the machine's owner can change how it authenticates"),
    ).toBeTruthy();
  });

  it("does not read an offline machine, and says why", async () => {
    const controller = withProviders();
    renderProviders(seed({ online: false }), controller);
    expect(await screen.findByText("Studio is offline, so its providers cannot be read or changed.")).toBeTruthy();
    // Nothing to ask and nothing to write to. A read would only spend the full timeout to say so.
    expect(controller.readMachineProviders).not.toHaveBeenCalled();
  });

  /*
    The settings-file choice, and the panel above it.

    Two reported defects, one root: the page described credentials without saying which document
    holds them, and then described the *wrong* document. `~/.claude.json` (the reference) and
    `~/.claude/settings.json` (this mode) are different files with different meanings, and the page
    named the first while reading the second.
  */
  it("names the file the settings-file choice reads, by its real path", async () => {
    renderProviders(seed(), withProviders());
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    const row = (modes.querySelector("input[value='settings-file']") as HTMLInputElement).closest("label");
    // The path, on the row that asks for trust in it. Without this a person is asked to accept
    // "credentials out of Claude's own settings file" about a file they cannot identify.
    expect(row?.textContent).toContain("/home/u/.claude/settings.json");
    // …and *not* the reference file, which this mode does not read.
    expect(row?.textContent).not.toContain("/home/u/.claude.json ");
  });

  it("names both of Codex's files, because its endpoint and its key live apart", async () => {
    renderProviders(seed(), withProviders());
    await selectProvider("Codex");
    const modes = await screen.findByLabelText("how Codex sessions authenticate");
    const row = (modes.querySelector("input[value='settings-file']") as HTMLInputElement).closest("label");
    // Naming one and silently reading the other is the same defect, and worse here: the unnamed
    // file is the one holding the key.
    expect(row?.textContent).toContain("/home/u/.codex/config.toml");
    expect(row?.textContent).toContain("/home/u/.codex/auth.json");
  });

  it("says what the selected mode will supply, not what the CLI happens to hold", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude" ? { ...entry, mode: "settings-file" as const } : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    const panel = await screen.findByRole("group", { name: "what Claude sessions will use" });
    // The endpoint out of the settings file is what a session gets…
    expect(panel.textContent).toContain("https://gateway.example/v1");
    expect(panel.textContent).toContain("/home/u/.claude/settings.json");
    // …and the OAuth account is not, so the panel must not describe it. This is the reported
    // defect verbatim: "still shows the oauth, not the cliproxy it is really using".
    expect(panel.textContent).not.toContain("a@example.com");
    expect(panel.textContent).not.toContain("Acme");
  });

  it("shows the OAuth account under CLI login, which is the one mode it is true of", async () => {
    renderProviders(seed(), withProviders());
    const panel = await screen.findByRole("group", { name: "what Claude sessions will use" });
    expect(panel.textContent).toContain("a@example.com");
    expect(panel.textContent).toContain("Read from /home/u/.claude.json — CADRE never writes it.");
  });

  it("shows the selected profile, not the vendor's own endpoint, under CADRE config", async () => {
    renderProviders(seed(), withProviders());
    await selectProvider("Codex");
    const panel = await screen.findByRole("group", { name: "what Codex sessions will use" });
    expect(panel.textContent).toContain("Proxy");
    expect(panel.textContent).toContain("https://api.alayalab.ai/v1");
    // `cliproxyapi` is what `~/.codex/config.toml` selects, and a profile displaces it.
    expect(panel.textContent).not.toContain("cliproxyapi");
  });

  it("says sessions fall back to the CLI login when the chosen mode supplies nothing", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude"
        ? { ...entry, mode: "settings-file" as const, settingsFile: { paths: ["/home/u/.claude/settings.json"], hasToken: false } }
        : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    const panel = await screen.findByRole("group", { name: "what Claude sessions will use" });
    // An empty settings file injects nothing, so the vendor resolves its own login — which means
    // the OAuth account really *is* the answer here, and saying so is the honest render.
    expect(panel.textContent).toContain("supplies nothing");
    expect(panel.textContent).toContain("a@example.com");
  });

  it("shows a credential's presence and never a credential", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude" ? { ...entry, mode: "settings-file" as const } : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    const panel = await screen.findByRole("group", { name: "what Claude sessions will use" });
    expect(panel.textContent).toContain("stored on this machine");
    // The wire shape carries no key at all, so the page cannot render one — asserted over the whole
    // document rather than the panel, because the point is that nothing anywhere shows it.
    // `document.body`, not the render's `container`: the modal is a portal, so a `container`
    // assertion would pass without looking at the dialog at all.
    expect(document.body.textContent).not.toContain("sk-");
    expect(document.body.textContent).not.toContain("ANTHROPIC_AUTH_TOKEN");
  });

  it("refuses to guess what a mode a newer CADRE invented will supply", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude" ? { ...entry, mode: "vault" as MachineProvider["mode"] } : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    const panel = await screen.findByRole("group", { name: "what Claude sessions will use" });
    // Showing the OAuth account here would be the original defect in its purest form: a credential
    // named beside a mode that may well not use it.
    expect(panel.textContent).not.toContain("a@example.com");
    expect(panel.textContent).toContain("cannot say");
  });

  it("drops the In-use note when the chosen mode is in fact supplying nothing", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude"
        ? { ...entry, mode: "settings-file" as const, settingsFile: { paths: ["/home/u/.claude/settings.json"], hasToken: false } }
        : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    await screen.findByRole("group", { name: "what Claude sessions will use" });
    // The note sat below the mode list on `settings-file` unconditionally, so a machine with an
    // empty settings file was told its sessions "take their endpoint and key" from a file that
    // holds neither — the same promise the panel above it exists to stop making.
    expect(screen.queryByText(/take the credentials shown above/)).toBeNull();
  });

  it("does not promise a key when only an endpoint crosses over", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude"
        ? {
            ...entry,
            mode: "settings-file" as const,
            // Reachable, and fenced on the daemon side: a codex provider naming an `env_key` CADRE
            // does not hold gets the endpoint and *not* the key
            // (`a_codex_key_is_not_renamed_into_a_variable_another_provider_named`), and a claude
            // settings file may carry `ANTHROPIC_BASE_URL` on its own.
            settingsFile: { paths: ["/home/u/.claude/settings.json"], baseUrl: "https://gw.example/v1", hasToken: false },
          }
        : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    const panel = await screen.findByRole("group", { name: "what Claude sessions will use" });
    // The panel is already exact — endpoint named, key absent…
    expect(panel.textContent).toContain("https://gw.example/v1");
    expect(panel.textContent).toContain("none, so nothing is supplied");
    // …so the note below must not enumerate a key beside it. Asserted over `document.body` rather
    // than the render's `container`, because the modal is a portal and a `container` assertion
    // here is vacuous — it matches nothing whatever the page says. (Raised by an independent review.)
    expect(document.body.textContent).not.toContain("endpoint and key");
  });

  it("keeps the In-use note where something really does cross over", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude" ? { ...entry, mode: "settings-file" as const } : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    expect(await screen.findByText(/take the credentials shown above/)).toBeTruthy();
  });

  /*
    A **regression fence rather than evidence for this change**, and worth saying so: it passed
    before the change too, because the old code always rendered this sentence. What it stops is the
    tempting repair -- synthesising "~/.claude/settings.json" on the client -- which would be a guess
    about somebody else's $HOME printed on a page whose whole claim is that it names real files.
    (An independent review flagged it as a test that passes unchanged; kept, for this reason.)
  */
  it("keeps the old wording for a daemon too old to report the path", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude" ? { ...entry, settingsFile: undefined } : entry,
    );
    renderProviders(seed(), withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) }));
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    const row = (modes.querySelector("input[value='settings-file']") as HTMLInputElement).closest("label");
    // A path invented client-side would be a guess about somebody else's `$HOME`, so the honest
    // fallback is the sentence that names no file.
    expect(row?.textContent).toContain("Credentials CADRE reads out of Claude's own settings file.");
    expect(row?.textContent).not.toContain("settings.json");
  });
});

describe("MachineSettingsPage - provider profiles", () => {
  const withProviders = (over: Partial<Controller> = {}) =>
    stubController({ readMachineProviders: vi.fn(async () => snapshot()), ...over });

  it("keeps Providers as one sidebar destination and opens its provider list", async () => {
    const store = seed();
    const controller = withProviders();
    renderProviderList(store, controller);

    const rail = screen.getByLabelText("machine settings sections");
    expect(within(rail).getAllByRole("button").map((button) => button.textContent)).toContain("Providers");
    expect(within(rail).queryByRole("button", { name: "Claude" })).toBeNull();

    const list = await screen.findByTestId("provider-list");
    expect(within(list).getByRole("heading", { name: "Providers" })).toBeTruthy();
    expect(within(list).getAllByRole("button")).toHaveLength(3);
  });

  it("lists multiple profiles under the same base provider type", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude"
        ? {
            ...entry,
            profiles: [
              { id: "claude-work", name: "Work", baseUrl: "https://work.example/v1", hasToken: true, models: [] },
              { id: "claude-personal", name: "Personal", baseUrl: "https://personal.example/v1", hasToken: true, models: [] },
            ],
          }
        : entry,
    );
    const controller = withProviders({ readMachineProviders: vi.fn(async () => snapshot({ providers })) });
    renderProviderList(seed(), controller);

    const list = await screen.findByTestId("provider-list");
    expect(within(list).getByRole("button", { name: /Work/ })).toBeTruthy();
    expect(within(list).getByRole("button", { name: /Personal/ })).toBeTruthy();
    expect(within(list).getByRole("button", { name: /Proxy/ })).toBeTruthy();
  });

  it("opens a provider card into its configuration page and can return to the list", async () => {
    renderProviderList(seed(), withProviders());
    const list = await screen.findByTestId("provider-list");
    await userEvent.click(within(list).getByRole("button", { name: /Proxy/ }));

    expect(await screen.findByLabelText("how Codex sessions authenticate")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to providers" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    expect(await screen.findByTestId("provider-list")).toBeTruthy();
  });

  it("returns to the provider list when a same-machine route clears its provider", async () => {
    const store = seed();
    const controller = withProviders();
    const rendered = renderProviderList(store, controller);
    const list = await screen.findByTestId("provider-list");
    await userEvent.click(within(list).getByRole("button", { name: /Proxy/ }));
    expect(await screen.findByLabelText("how Codex sessions authenticate")).toBeTruthy();

    rendered.rerender(
      <AppProvider value={{ store, controller }}>
        <MachineSettingsPage
          route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "providers", nonce: 2 }}
        />
      </AppProvider>,
    );

    expect(await screen.findByTestId("provider-list")).toBeTruthy();
  });

  it("returns to the provider list after leaving and reopening Providers", async () => {
    const store = seed();
    const controller = withProviders();
    renderProviders(store, controller);
    expect(await screen.findByLabelText("how Claude sessions authenticate")).toBeTruthy();

    const rail = screen.getByLabelText("machine settings sections");
    await userEvent.click(within(rail).getByRole("button", { name: "General" }));
    await userEvent.click(within(rail).getByRole("button", { name: "Providers" }));
    expect(await screen.findByTestId("provider-list")).toBeTruthy();
  });

  it("offers only OAuth/setup-token login and Base URL plus API key", async () => {
    renderProviders(seed(), withProviders());
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    expect([...modes.querySelectorAll("input[type=radio]")].map((input) => (input as HTMLInputElement).value)).toEqual([
      "cli",
      "profile",
    ]);
    expect(modes.textContent).toContain("OAuth / setup token login");
    expect(modes.textContent).toContain("Base URL + API key");
    expect(modes.textContent).not.toContain("Settings file");
    expect(modes.textContent).not.toContain("CADRE config");
  });

  it("allows an optional profile name and stores the base URL and API key in CADRE config", async () => {
    const controller = withProviders({
      writeMachineProviders: vi.fn(async () => snapshot()),
    });
    renderProviders(seed(), controller);
    await userEvent.click(await screen.findByLabelText("show the form for adding a Claude profile"));
    await userEvent.type(screen.getByLabelText("Base URL"), "https://gateway.example/v1");
    await userEvent.type(screen.getByLabelText("API key / setup token"), "secret-value");
    await userEvent.click(screen.getByLabelText("add a Claude profile"));

    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    const config = (controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]?.[2] as {
      profiles: Array<{ name: string; baseUrl?: string; token?: string }>;
    };
    expect(config.profiles[0]).toMatchObject({
      name: "Claude 1",
      baseUrl: "https://gateway.example/v1",
      token: "secret-value",
    });
    expect(document.body.textContent).not.toContain("secret-value");
  });

  it("switches between profiles of one vendor by writing the active profile", async () => {
    const providers = PROVIDERS.map((entry) =>
      entry.vendor === "claude"
        ? {
            ...entry,
            mode: "profile" as const,
            activeProfileId: "claude-work",
            profiles: [
              { id: "claude-work", name: "Work", baseUrl: "https://work.example/v1", hasToken: true, models: [] },
              { id: "claude-personal", name: "Personal", baseUrl: "https://personal.example/v1", hasToken: true, models: [] },
            ],
          }
        : entry,
    );
    const controller = withProviders({
      readMachineProviders: vi.fn(async () => snapshot({ providers })),
      writeMachineProviders: vi.fn(async () => snapshot({ providers })),
    });
    renderProviders(seed(), controller);
    await screen.findByLabelText("how Claude sessions authenticate");
    await userEvent.click(screen.getByRole("radio", { name: /Personal/ }));

    await waitFor(() => {
      expect((controller.writeMachineProviders as ReturnType<typeof vi.fn>).mock.calls[0]?.[2]).toMatchObject({
        mode: "profile",
        activeProfileId: "claude-personal",
      });
    });
  });
});
