import type { MachinePluginBrokenMsg, MachinePluginStateMsg, MachinePluginUnreadableMsg, NodeRuntimeResolutionMsg, PluginInstalledMsg, SessionSummary } from "@cadre/protocol";
import { getMachineSettingsDialog, resetMachineSettingsDialog } from "../machine/machineSettingsDialogStore.js";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import { selectLocalMachineId } from "../../store/context.js";
import type { Controller, MachinePluginsSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { pickOption } from "../../test-support/select.js";
import { resetPluginAssetsForTest, setPluginAssetSource } from "../../workbench/pluginAssets.js";
import { getWorkspaceDialog, openPluginStore, openWorkspacePage, resetWorkspacePage } from "./route.js";
import { PluginStorePage } from "./PluginStorePage.js";
import { WorkspaceDialogHost } from "./WorkspaceDialogHost.js";
import { createRegistryClient, type RegistryClient } from "../../plugins/registryClient.js";
import gearZeroHelpManifest from "../../../../../plugins/gear-zero-help/manifest.json" with { type: "json" };
import gearZeroSyncManifest from "../../../../../plugins/gear-zero-sync/manifest.json" with { type: "json" };
import godotPlayManifest from "../../../../../plugins/godot-play/manifest.json" with { type: "json" };

const localBridge = vi.hoisted(() => ({ create: vi.fn() }));
// Only the connection is faked. `routePluginControllerByMachine` is the real one: it is the thing
// that decides which controller a command reaches, so a stub of it would test the stub.
vi.mock("./localPluginController.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./localPluginController.js")>()),
  createLocalPluginController: localBridge.create,
}));

const pluginEditor = vi.hoisted(() => {
  const open = vi.fn(async () => {});
  return { open, register: vi.fn(async () => ({ open })) };
});
vi.mock("../../workbench/pluginPane.js", () => ({
  registerPluginEditor: () => pluginEditor.register(),
}));

/**
 * The native file dialog, which has no headless equivalent -- see `tauri/pluginArchive.ts`. Mocked
 * as a module because that is the seam the page imports; whether the *bridge* exists is a separate
 * question, and `withTauriBridge` below is what answers it.
 */
const archive = vi.hoisted(() => ({ pick: vi.fn<[], Promise<string | null>>(async () => null) }));
vi.mock("../../tauri/pluginArchive.js", () => ({ pickPluginArchive: archive.pick }));

/** Pretend this page is running in a packaged window, which is what `canInstallFromFile` asks about. */
function withTauriBridge() {
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: () => {} };
}

const PLUGIN: MachinePluginStateMsg = {
  manifest: {
    id: "cadre.asset-studio",
    engines: { cadre: "*" },
    name: "Asset Studio",
    version: "0.2.0",
    description: "Generate and manage game assets from within CADRE.",
    permissions: ["network", "storage"],
    contributions: [
      { kind: "editor", id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
      { kind: "service", id: "cadre.asset-studio.service", name: "Asset Studio Service", scope: { min: "project", max: "session" } },
    ],
  },
  enabled: false,
};

const CONFIGURABLE: MachinePluginStateMsg = {
  ...PLUGIN,
  manifest: {
    ...PLUGIN.manifest,
    settings: [
      {
        key: "provider",
        kind: "select",
        label: "Image provider",
        options: [
          { value: "openai-compatible", label: "OpenAI-compatible image API" },
          { value: "deterministic", label: "Built-in placeholder (offline)" },
        ],
      },
      { key: "model", kind: "text", label: "Model", placeholder: "gpt-image-1" },
      { key: "apiKey", kind: "secret", label: "API key" },
    ],
  },
};

/**
 * A manifest whose option values are the strings a reserved sentinel would have taken.
 *
 * `none` is what the "not set" row carries internally, and a plugin author is entitled to declare
 * an option called exactly that -- `PluginSettingOption.value` is any non-empty string up to 200
 * characters. This fixture exists because the first version of the Radix conversion compared
 * against a bare sentinel, so a row spelling it would have shared one value with the em dash:
 * picking the real option would have cleared the field instead of setting it.
 */
const COLLIDING: MachinePluginStateMsg = {
  ...PLUGIN,
  manifest: {
    ...PLUGIN.manifest,
    settings: [
      {
        key: "mode",
        kind: "select",
        label: "Mode",
        options: [
          { value: "none", label: "None of them" },
          { value: "id:none", label: "Encoded-looking" },
        ],
      },
    ],
  },
};

const FUTURE_PLUGIN: MachinePluginStateMsg = {
  manifest: {
    id: "cadre.desktop-pet",
    engines: { cadre: "*" },
    name: "Desktop Pet",
    version: "0.1.0",
    description: "A future widget contribution.",
    permissions: [],
    contributions: [{ kind: "widget", id: "cadre.desktop-pet.widget", title: "Desktop Pet", entry: "pet.html", scope: { min: "app", max: "app" } }],
  },
  enabled: false,
};

/** What a `machine.plugins.install` puts on a machine: a package with a provenance of its own. */
const INSTALLED_AT: PluginInstalledMsg = { version: "1.0.0", source: "path", installedAt: "2026-09-09T00:00:00Z", platform: "any" };
const SIDELOADED: MachinePluginStateMsg = {
  manifest: {
    id: "hello-frame",
    name: "Hello Frame",
    version: "1.0.0",
    engines: { cadre: "*" },
    description: "A package somebody added by hand.",
    permissions: [],
    contributions: [{ kind: "editor", id: "hello-frame.editor", title: "Hello Frame", entry: "frame/hello.html", scope: { min: "project", max: "session" } }],
  },
  enabled: true,
  installed: INSTALLED_AT,
};

const ZERO_PALETTE = {
  bg: "#f0eee9", surface: "#ffffff", fg: "#1a1a1a", muted: "#6a6a6a", border: "#1a1a1a",
  accent: "#2368c4", accentFg: "#ffffff", ok: "#1e7b48", warn: "#8a6400", err: "#b8323d",
};

const THEME_PLUGIN: MachinePluginStateMsg = {
  manifest: {
    id: "cadre.zero-theme",
    engines: { cadre: "*" },
    name: "Gear Zero Theme",
    version: "0.1.0",
    description: "Paper and ink.",
    permissions: [],
    contributions: [{
      kind: "theme",
      id: "cadre.zero-theme.zero",
      name: "Gear Zero",
      radius: "12px",
      density: "comfortable",
      light: ZERO_PALETTE,
      dark: ZERO_PALETTE,
      fonts: { body: "Space Grotesk", mono: "Space Mono" },
      surface: { borderWidth: "2px", popShadow: "4px" },
    }],
  },
  enabled: false,
};

const SESSION: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/work/game",
  name: "Build assets",
  status: "running",
  startedAt: "2026-09-03T00:00:00.000Z",
  lastSeq: 0,
  state: "alive",
};

const SERVER: JoinedServer = {
  serverId: "https://relay.example#u-1",
  relayUrl: "https://relay.example",
  userId: "u-1",
  publicKey: "public",
  secretKey: "secret",
  displayName: "Ada",
};

function enabled(value: boolean): MachinePluginStateMsg {
  return { ...PLUGIN, enabled: value };
}

function seed(options: {
  plugins?: readonly MachinePluginStateMsg[];
  /** Package directories the daemon could not load, as `machine.plugins.result` reports them. */
  broken?: readonly MachinePluginBrokenMsg[];
  /** Entries the reader of the roster could not read, as the tolerant reader reports them. */
  unreadable?: readonly MachinePluginUnreadableMsg[];
  /** Plugin ids the daemon says it is still installing, as the same result reports them. */
  installing?: readonly string[];
  online?: boolean;
  session?: boolean;
  remote?: boolean;
  remotePermission?: "write" | "read" | "none";
  /** Whether the relay says this viewer may manage the remote machine -- what installs there need. */
  remoteManage?: boolean;
} = {}) {
  const store = createSessionStore();
  // An install whose recorded answer is exactly what the machine had enabled - set, not seeded, so
  // these flows do not also carry the fresh-install defaults (`DEFAULT_INSTALLED_PLUGINS`), which
  // `installedPlugins.test.ts` covers on their own.
  store.setState({ installedPlugins: (options.plugins ?? []).filter((plugin) => plugin.enabled).map((plugin) => plugin.manifest.id) });
  if (options.remote) {
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId });
  }
  // In the relay context the machine is a *remote* one the relay listed; in the local context it is
  // this box. Same row either way -- the page is not supposed to be able to tell.
  store.getState().setMachines([{
    machineId: "m-1",
    name: "Studio",
    online: options.online ?? true,
    capabilities: [],
    lastSeenAt: "2026-09-03T00:00:00.000Z",
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.broken === undefined ? {} : { pluginsBroken: options.broken }),
    ...(options.unreadable === undefined ? {} : { pluginsUnreadable: options.unreadable }),
    ...(options.installing === undefined ? {} : { pluginsInstalling: options.installing }),
  }], options.remote ? SERVER.serverId : undefined);
  if (options.remote) {
    // The relay's own answer about this viewer's role on the machine, as `GET /machines/access` files it.
    store.getState().setMachineAccess(
      [{ machineId: "m-1", permission: options.remotePermission ?? "write", manage: options.remoteManage ?? true }],
      SERVER.serverId,
    );
  }
  if (options.session) {
    store.getState().applyEvent({ type: "session.list.result", sessions: [SESSION] });
    store.getState().setActiveSession(SESSION.sessionId);
  }
  return store;
}

/** A daemon that found no Node anywhere -- what a service plugin's card has to say something about. */
const NO_NODE: NodeRuntimeResolutionMsg = {
  node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};
const SYSTEM_NODE: NodeRuntimeResolutionMsg = {
  ...NO_NODE,
  node: { path: "/usr/local/bin/node", version: "22.12.0", source: "system" },
  system: { path: "/usr/local/bin/node", version: "22.12.0", source: "system" },
  systemError: null,
};

function controller(overrides: Partial<Controller> = {}) {
  return {
    readMachinePlugins: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] })),
    // The real controller writes the answer into the store as it settles; a fake that only resolves
    // leaves the row's `nodeRuntime` absent, which is the "not asked yet" the page must stay quiet on.
    readMachineNode: vi.fn(async () => ({ resolution: SYSTEM_NODE, version: "v1", installing: false })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] })),
    installMachinePlugin: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] })),
    uninstallMachinePlugin: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] })),
    readPluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writePluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    switchContext: vi.fn(async () => {}),
    ...overrides,
  } as unknown as Controller;
}

function mount(store: ReturnType<typeof seed>, activeController = controller()) {
  render(
    <AppProvider value={{ store, controller: activeController }}>
      <PluginStorePage />
    </AppProvider>,
  );
  return activeController;
}

it("does not claim the Rust Godot Play service requires Node.js", async () => {
  const godot: MachinePluginStateMsg = { manifest: godotPlayManifest as MachinePluginStateMsg["manifest"], enabled: true };
  const store = seed({ plugins: [godot, PLUGIN], session: true });
  store.getState().setMachineNodeRuntime("m-1", NO_NODE);
  mount(store);
  expect(await screen.findByRole("button", { name: "View details for Godot Play" })).toBeDefined();
  expect(screen.queryByRole("note", { name: /Godot Play requires Node/ })).toBeNull();
  expect(screen.getByRole("note", { name: /Asset Studio requires Node/ })).toBeDefined();
  await userEvent.setup().click(screen.getByRole("button", { name: "Open Godot Play" }));
  expect(pluginEditor.open).toHaveBeenCalledWith(
    expect.objectContaining({ pluginId: "cadre.godot-play", contributionId: "cadre.godot-play.editor", machineId: "m-1", workspacePath: "/work/game", sessionId: "s-1" }), "m-1", "Godot Play");
});

beforeEach(() => {
  localStorage.clear();
  // `machineId` is what the router dispatches on, and it is this box by definition -- read from the
  // local context so a fixture with no local machine (`seed({ remote: true })`) routes to the base
  // controller, exactly as the real bridge does before its handshake answers.
  localBridge.create.mockImplementation((store: ReturnType<typeof seed>, base: Controller) => ({
    load: async () => {},
    dispose: vi.fn(),
    machineId: () => selectLocalMachineId(store.getState()),
    controller: base,
  }));
  resetWorkspacePage();
  resetMachineSettingsDialog();
  pluginEditor.open.mockReset();
  pluginEditor.open.mockResolvedValue(undefined);
  pluginEditor.register.mockReset();
  pluginEditor.register.mockResolvedValue({ open: pluginEditor.open });
});

afterEach(() => {
  // The bridge is a global; a test that pretended to be packaged must not leave the next one there.
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  archive.pick.mockReset();
  archive.pick.mockResolvedValue(null);
});

/**
 * No unit test reaches the network.
 *
 * The Store builds a registry client from the Registry URL setting, which defaults to the official
 * one, so an unstubbed run would put a real request to a public host behind every case in this
 * file. Rejecting is the honest stub — it is the `offline` branch, which is a state the page has to
 * survive anyway — and the catalog cases below hand the page a client of their own instead.
 */
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in unit tests"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PluginStorePage", () => {
  /**
   * A plugin with a background service needs a Node on the machine that runs it. The card says so
   * only once the daemon has *reported* that it found none -- an unread resolution is silence, not
   * a warning -- and the button it offers is the route to where the fix lives: that machine's own
   * Node.js page, for this box as for any other (design 2026-09-07 §D5).
   */
  it("flags a service plugin when the daemon reports no Node, with a route to its Node.js page, and asks the daemon once", async () => {
    const store = seed({ plugins: [PLUGIN, FUTURE_PLUGIN], broken: [], unreadable: [], installing: [] });
    const active = mount(store, controller());
    await screen.findByRole("button", { name: "View details for Asset Studio" });
    expect(active.readMachineNode).toHaveBeenCalledWith("m-1");

    // Not yet reported: nothing is said, and no button is offered.
    expect(screen.queryByRole("note", { name: /requires Node\.js/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "open Settings to choose or download Node.js" })).toBeNull();

    // The daemon's answer lands in the store -- as the real controller's `settleNode` puts it there.
    act(() => store.getState().setMachineNodeRuntime("m-1", NO_NODE));
    const note = await screen.findByRole("note", { name: "Asset Studio requires Node.js, which was not found on this machine" });
    expect(note.textContent).toBe("Requires Node.js — not found");
    // Only the plugin with a service: the pet needs no Node and says nothing about it.
    expect(screen.getAllByRole("note")).toHaveLength(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "open Settings to choose or download Node.js" }));
    expect(getMachineSettingsDialog()).toMatchObject({ machineId: "m-1", section: "node" });

    // A Node found later takes the flag away.
    act(() => store.getState().setMachineNodeRuntime("m-1", SYSTEM_NODE));
    await waitFor(() => { expect(screen.queryByRole("note", { name: /requires Node\.js/ })).toBeNull(); });
  });

  it("loads the local roster and lists every plugin the daemon reports -- the roster is the catalog", async () => {
    const activeController = mount(seed({ plugins: [PLUGIN, FUTURE_PLUGIN], broken: [], unreadable: [], installing: [] }));

    expect(await screen.findByText("Asset Studio")).toBeDefined();
    expect(screen.getByText(PLUGIN.manifest.description!)).toBeDefined();
    expect(within(screen.getByRole("list", { name: "Plugin Store" })).getAllByRole("listitem")).toHaveLength(2);
    // The type filter offers only the kinds the catalog has: no Theme pill for a build without one.
    const filter = screen.getByRole("group", { name: "Filter by contribution type" });
    expect(within(filter).getAllByRole("button").map((b) => b.textContent)).toEqual(["All", "Editor", "Widget", "Service", "Installed ·0", "Official ·2"]);
    // A bundled widget plugin is offered too: this page is the only place a plugin can be turned on.
    expect(screen.getByText("Desktop Pet")).toBeDefined();
    // Nothing is installed yet, so the filter reports zero.
    expect(screen.getByRole("button", { name: "Installed · 0" })).toBeDefined();
    expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
  });

  it("filters installed plugins and opens their details", async () => {
    mount(seed({ plugins: [enabled(true), FUTURE_PLUGIN], broken: [], unreadable: [], installing: [] }));
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Installed · 1" }));
    const tile = screen.getByRole("button", { name: "View details for Asset Studio" });
    expect(screen.queryByRole("button", { name: "View details for Desktop Pet" })).toBeNull();
    expect(within(tile).getByText("Asset Studio")).toBeDefined();
    await user.click(tile);
    const dialog = screen.getByRole("dialog", { name: "Asset Studio" });
    expect(within(dialog).getByText("Version 0.2.0")).toBeDefined();
    expect(within(dialog).getByText("Official")).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(tile);
  });

  it("narrows the catalog by search text and by contribution type, and clears both at once", async () => {
    mount(seed({ plugins: [PLUGIN, FUTURE_PLUGIN], broken: [], unreadable: [], installing: [] }));
    const user = userEvent.setup();
    await screen.findByText("Asset Studio");

    // Search matches the description too, not only the name.
    await user.type(screen.getByRole("searchbox", { name: "Search plugins" }), "future");
    expect(screen.queryByText("Asset Studio")).toBeNull();
    expect(screen.getByText("Desktop Pet")).toBeDefined();

    await user.clear(screen.getByRole("searchbox", { name: "Search plugins" }));
    await user.click(screen.getByRole("button", { name: "Editor" }));
    expect(screen.getByRole("button", { name: "Editor" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Asset Studio")).toBeDefined();
    expect(screen.queryByText("Desktop Pet")).toBeNull();

    await user.type(screen.getByRole("searchbox", { name: "Search plugins" }), "pet");
    // The rows and their statuses are gone, so the empty message is the live region that says so.
    expect(screen.getByRole("status").textContent).toBe("No plugins match “pet”.");
    await user.click(screen.getByRole("button", { name: "Clear search and filters" }));
    expect(screen.getByText("Asset Studio")).toBeDefined();
    expect(screen.getByText("Desktop Pet")).toBeDefined();
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    // Clearing unmounted the button that was pressed; the caret lands in the search box, not on body.
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search plugins" }));
  });

  it("intersects Installed and Official with the selected type and clears every filter", async () => {
    const plugin = (id: string, name: string, enabled: boolean): MachinePluginStateMsg => ({
      ...PLUGIN, enabled, manifest: { ...PLUGIN.manifest, id, name },
    });
    mount(seed({ plugins: [
      plugin("cadre.asset-studio", "Official Installed", true),
      plugin("cadre.desktop-pet", "Official Available", false),
      plugin("acme.installed", "Community Installed", true),
      plugin("acme.available", "Community Available", false),
    ], broken: [], unreadable: [], installing: [] }));
    const user = userEvent.setup();
    const rows = () => within(screen.getByRole("list", { name: "Plugin Store" })).getAllByRole("listitem");
    expect(rows()).toHaveLength(4);
    await user.click(screen.getByRole("button", { name: "Editor" }));
    await user.click(screen.getByRole("button", { name: /^Official ·/ }));
    expect(rows()).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: /^Installed ·/ }));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]!).getByText("Official Installed", { exact: true })).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Service" }));
    expect(screen.getByRole("button", { name: "Editor" }).getAttribute("aria-pressed")).toBe("false");
    expect(rows()).toHaveLength(1);
    await user.type(screen.getByRole("searchbox"), "no match");
    await user.click(screen.getByRole("button", { name: "Clear search and filters" }));
    expect(rows()).toHaveLength(4);
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /^Official ·/ }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: /^Installed ·/ }).getAttribute("aria-pressed")).toBe("false");
    await user.click(screen.getByRole("button", { name: "View details for Community Installed" }));
    expect(within(screen.getByRole("dialog")).queryByText("Official", { exact: true })).toBeNull();
  });

  it("installs without optimistic state and blocks duplicate submissions", async () => {
    const store = seed({ plugins: [PLUGIN], session: true });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const write = vi.fn(async (_machineId: string, _pluginId: string, value: boolean) => {
      await pending;
      const plugins = [enabled(value)];
      store.getState().setMachinePlugins("m-1", plugins);
      return { plugins, broken: [], unreadable: [], installing: [] };
    });
    mount(store, controller({ setMachinePluginEnabled: write }));
    const user = userEvent.setup();
    const install = await screen.findByRole("button", { name: "Install Asset Studio" }) as HTMLButtonElement;

    await user.click(install);
    expect(write).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true, undefined);
    expect(install.disabled).toBe(true);
    expect(install.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Installing Asset Studio…");
    expect(screen.queryByText("Installed")).toBeNull();
    await user.click(install);
    expect(write).toHaveBeenCalledTimes(1);

    act(() => finish());
    expect(await screen.findByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
    expect(screen.getByText("Installed", { exact: true })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Asset Studio installed");
    expect(screen.getByRole("button", { name: "Open Asset Studio" })).toBeDefined();
  });

  it("rechecks the active context before a stale install control can send", async () => {
    const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
    const write = vi.fn(async () => ({ plugins: [enabled(true)], broken: [], unreadable: [], installing: [] }));
    mount(store, controller({ setMachinePluginEnabled: write }));
    const install = await screen.findByRole("button", { name: "Install Asset Studio" });

    act(() => {
      store.getState().addServer(SERVER);
      store.getState().ensureContextForServer(SERVER);
      store.getState().setActiveScope({ contextId: SERVER.serverId });
      install.click();
    });

    expect(write).not.toHaveBeenCalled();
  });

  it("uninstalls app-wide without changing the machine's enabled bit", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    const activeController = mount(store);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Uninstall Asset Studio" }));
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
    expect(store.getState().machines.get("m-1")?.plugins?.[0]?.enabled).toBe(true);
    expect(store.getState().installedPlugins).not.toContain("cadre.asset-studio");
    expect(screen.getByRole("button", { name: "Install Asset Studio" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
  });

  it("keeps the daemon's state and restores the action after a refused install", async () => {
    mount(
      seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }),
      controller({
        setMachinePluginEnabled: vi.fn(async () => {
          throw new Error("only the machine owner can change plugins");
        }),
      }),
    );

    await userEvent.setup().click(await screen.findByRole("button", { name: "Install Asset Studio" }));

    expect((await screen.findByRole("alert")).textContent).toContain("only the machine owner");
    expect(screen.queryByText("Installed")).toBeNull();
    expect((screen.getByRole("button", { name: "Install Asset Studio" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a failed first read and retries it", async () => {
    const store = seed();
    const read = vi.fn()
      .mockRejectedValueOnce(new Error("daemon timeout"))
      .mockImplementationOnce(async () => {
        store.getState().setMachinePlugins("m-1", [PLUGIN]);
        return { plugins: [PLUGIN], broken: [], unreadable: [], installing: [] } satisfies MachinePluginsSnapshot;
      });
    mount(store, controller({ readMachinePlugins: read }));

    expect((await screen.findByRole("alert")).textContent).toContain("Plugins could not be loaded: daemon timeout");
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Asset Studio")).toBeDefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  /**
   * Opening the store in a relay context before the pool has finished dialling: the read on mount is
   * refused at once (`no connection to <machine> yet`, `machinePluginsReachable`), and the roster
   * then arrives by the *background* subscription, which does not go through this page's `read`.
   * Without clearing on that arrival the refusal stayed on screen as a full-page error over a
   * catalog that works, and only "Try again" cleared it.
   */
  it("clears a read that failed before the machine was reachable when its roster arrives another way", async () => {
    openPluginStore();
    const store = seed();
    const read = vi.fn(async () => { throw new Error("no connection to m-1 yet"); });
    mount(store, controller({ readMachinePlugins: read }));

    expect((await screen.findByRole("alert")).textContent).toContain("no connection to m-1 yet");

    // The dial lands and the controller's own roster subscription writes the row.
    act(() => store.getState().setMachinePlugins("m-1", [PLUGIN]));

    expect(await screen.findByRole("button", { name: "View details for Asset Studio" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps the cached catalog visible while the machine is offline", async () => {
    const activeController = mount(seed({ plugins: [enabled(true)], online: false, session: true }));

    expect(await screen.findByRole("button", { name: "View details for Asset Studio" })).toBeDefined();
    expect(screen.getByText("Installed", { exact: true })).toBeDefined();
    expect(screen.getAllByText("Offline").length).toBeGreaterThan(0);
    expect((screen.getByRole("button", { name: "Uninstall Asset Studio" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
    expect(activeController.readMachinePlugins).not.toHaveBeenCalled();
  });

  it("opens details with permissions and contributions, then restores focus on Escape", async () => {
    mount(seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));
    const user = userEvent.setup();
    const details = await screen.findByRole("button", { name: "View details for Asset Studio" });
    details.focus();
    await user.click(details);

    const dialog = screen.getByRole("dialog", { name: "Asset Studio" });
    expect(within(dialog).getByText("Network")).toBeDefined();
    expect(within(dialog).getByText("Storage")).toBeDefined();
    expect(within(dialog).getByText("Asset Studio Service")).toBeDefined();
    expect(within(dialog).getByText("Editor")).toBeDefined();
    expect(within(dialog).getByText("Service")).toBeDefined();
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(details);
  });

  /*
    Both directions in one case, because they are one property: the row a stored value lands on,
    and the value the row it was picked from sends back.
  */
  it("keeps an option value that spells the internal not-set row distinct from it", async () => {
    const readPluginConfig = vi.fn(async () => ({ values: { mode: "none" }, secretsSet: [] }));
    const writePluginConfig = vi.fn(async () => ({ values: { mode: "id:none" }, secretsSet: [] }));
    mount(seed({ plugins: [COLLIDING], broken: [], unreadable: [], installing: [] }), controller({
      readMachinePlugins: vi.fn(async () => ({ plugins: [COLLIDING], broken: [], unreadable: [], installing: [] })),
      readPluginConfig,
      writePluginConfig,
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Asset Studio" }));
    const dialog = screen.getByRole("dialog", { name: "Asset Studio" });
    await waitFor(() => expect(readPluginConfig).toHaveBeenCalled());

    // A stored `none` is the *option*, not the em dash: it has a label, and this is it.
    const mode = within(dialog).getByLabelText("Mode");
    await waitFor(() => expect(mode.textContent).toBe("None of them"));

    // And a value that already looks encoded survives the round trip unchanged.
    await pickOption(user, mode, "Encoded-looking");
    await user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    await waitFor(() =>
      expect(writePluginConfig).toHaveBeenCalledWith("m-1", "cadre.asset-studio", { mode: "id:none" }, undefined),
    );
  });

  /**
   * A stored value the manifest no longer offers is **named**, not blanked.
   *
   * Reachable: the config file outlives the manifest version that wrote it, and the plugin's own
   * service writes there too. Radix shows a placeholder only for the empty value, so a value with
   * no matching row leaves the trigger empty -- the control would say "not set" about a setting
   * that is set, and the next save would write that back.
   */
  it("names a stored value the manifest has stopped offering", async () => {
    const writePluginConfig = vi.fn(async () => ({ values: { provider: "retired-engine" }, secretsSet: [] }));
    const readPluginConfigMock = vi.fn(async () => ({ values: { provider: "retired-engine" }, secretsSet: [] }));
    mount(seed({ plugins: [CONFIGURABLE], broken: [], unreadable: [], installing: [] }), controller({
      readMachinePlugins: vi.fn(async () => ({ plugins: [CONFIGURABLE], broken: [], unreadable: [], installing: [] })),
      readPluginConfig: readPluginConfigMock,
      writePluginConfig,
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Asset Studio" }));
    const dialog = screen.getByRole("dialog", { name: "Asset Studio" });

    await waitFor(() =>
      expect(within(dialog).getByLabelText("Image provider").textContent).toBe("retired-engine"),
    );

    // And saving without touching it keeps it, rather than clearing a setting nobody edited.
    await user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    await waitFor(() =>
      expect(writePluginConfig).toHaveBeenCalledWith(
        "m-1",
        "cadre.asset-studio",
        { provider: "retired-engine", model: "" },
        undefined,
      ),
    );
  });

  it("shows the manifest's settings in the details drawer, reads what is stored, and writes values with the typed secret", async () => {
    const readPluginConfig = vi.fn(async () => ({ values: { provider: "deterministic" }, secretsSet: [] }));
    const writePluginConfig = vi.fn(async () => ({
      values: { provider: "openai-compatible", model: "gpt-image-1" },
      secretsSet: ["apiKey"],
    }));
    mount(seed({ plugins: [CONFIGURABLE], broken: [], unreadable: [], installing: [] }), controller({
      readMachinePlugins: vi.fn(async () => ({ plugins: [CONFIGURABLE], broken: [], unreadable: [], installing: [] })),
      readPluginConfig,
      writePluginConfig,
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Asset Studio" }));
    const dialog = screen.getByRole("dialog", { name: "Asset Studio" });

    // Read on open, for this machine and plugin; the stored choice is what the select shows.
    await waitFor(() => expect(readPluginConfig).toHaveBeenCalledWith("m-1", "cadre.asset-studio"));
    // The rendered label, because a Radix trigger has no `.value`: what it shows is the stored
    // choice's row text, which is the fact this line was always about.
    const provider = within(dialog).getByLabelText("Image provider");
    await waitFor(() => expect(provider.textContent).toBe("Built-in placeholder (offline)"));
    expect(within(dialog).getByText("Not set.")).toBeDefined();

    await pickOption(user, provider, "OpenAI-compatible image API");
    await user.type(within(dialog).getByLabelText("Model"), "gpt-image-1");
    await user.type(within(dialog).getByLabelText("API key"), "sk-live-1");
    await user.click(within(dialog).getByRole("button", { name: "Save settings" }));

    // Every non-secret field travels (so an emptied one clears); the secret travels only because it was typed.
    await waitFor(() => expect(writePluginConfig).toHaveBeenCalledWith(
      "m-1",
      "cadre.asset-studio",
      { provider: "openai-compatible", model: "gpt-image-1" },
      { apiKey: "sk-live-1" },
    ));
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toContain("Settings saved."));
    // The status beside Save carries a plugin's or daemon's words on failure: a flex item that may
    // shrink and break anywhere, beside a Save that does not.
    const saveStatus = within(dialog).getByRole("status");
    expect(saveStatus.className).toContain("min-w-0");
    expect(saveStatus.className).toContain("[overflow-wrap:anywhere]");
    expect(within(dialog).getByRole("button", { name: "Save settings" }).className).toContain("shrink-0");
    // After the write the secret is reported as set, and the box is blank again -- never the value.
    expect(within(dialog).getByText("Set. Leave blank to keep it.")).toBeDefined();
    expect((within(dialog).getByLabelText("API key") as HTMLInputElement).value).toBe("");

    // A second save with the secret box blank leaves the secret out entirely: blank means keep.
    writePluginConfig.mockClear();
    await user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(writePluginConfig).toHaveBeenCalledWith(
      "m-1",
      "cadre.asset-studio",
      { provider: "openai-compatible", model: "gpt-image-1" },
      undefined,
    ));
  });

  it("offers Apply for an enabled theme contribution, which sets the theme and takes its fonts", async () => {
    const store = seed({ plugins: [{ ...THEME_PLUGIN, enabled: true }], broken: [], unreadable: [], installing: [] });
    mount(store, controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [{ ...THEME_PLUGIN, enabled: true }], broken: [], unreadable: [], installing: [] })) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();

    const before = store.getState().fonts;
    await user.click(within(dialog).getByRole("button", { name: "Apply the Gear Zero theme" }));
    expect(store.getState().themeId).toBe("cadre-zero-theme-zero");
    // Only the roles the theme recommends move; the display font it did not name is left alone.
    expect(store.getState().fonts).toEqual({ ...before, body: "Space Grotesk", mono: "Space Mono" });
    const applied = within(dialog).getByRole("button", { name: "Apply the Gear Zero theme" }) as HTMLButtonElement;
    expect(applied.textContent).toBe("Applied");
    expect(applied.disabled).toBe(true);
  });

  /**
   * A theme id that collides with a built-in's resolves to the **built-in**: `mergeThemes` keeps
   * the built-in, exactly as it does for a user's own theme file. Offering Apply there would paint
   * something else, take this plugin's fonts on the way, and then call itself "Applied".
   */
  it("offers no Apply for a theme contribution whose id a built-in already owns", async () => {
    const colliding: MachinePluginStateMsg = {
      ...THEME_PLUGIN,
      enabled: true,
      manifest: {
        ...THEME_PLUGIN.manifest,
        contributions: [{ ...THEME_PLUGIN.manifest.contributions[0]!, id: "quiet.editorial" }],
      },
    };
    mount(seed({ plugins: [colliding], broken: [], unreadable: [], installing: [] }), controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [colliding], broken: [], unreadable: [], installing: [] })) }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Apply the Gear Zero theme" })).toBeNull();
  });

  it("offers no Apply for a theme whose plugin is not installed", async () => {
    mount(seed({ plugins: [THEME_PLUGIN], broken: [], unreadable: [], installing: [] }), controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [THEME_PLUGIN], broken: [], unreadable: [], installing: [] })) }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Apply the Gear Zero theme" })).toBeNull();
  });

  it("closes only the details drawer on Escape when hosted as the Plugin Store dialog", async () => {
    const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
    openPluginStore();
    render(
      <AppProvider value={{ store, controller: controller() }}>
        <WorkspaceDialogHost />
      </AppProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Asset Studio" }));
    expect(screen.getByRole("dialog", { name: "Asset Studio" })).toBeDefined();
    await user.keyboard("{Escape}");

    // The drawer goes; the Store, itself a dialog now, stays.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Asset Studio" })).toBeNull());
    expect(getWorkspaceDialog()?.page).toBe("plugins");
    expect(screen.getByRole("dialog", { name: "Plugin Store" })).toBeDefined();
  });

  it("opens the unique editor for a matching current session and closes the store", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    openPluginStore("m-1");
    mount(store);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));

    // Opened with the chat and its directory: the Store stands where the active chat stands.
    expect(pluginEditor.open).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", machineId: "m-1", workspacePath: "/work/game", sessionId: "s-1" }),
      "m-1",
      "Asset Studio",
    );
    expect(getWorkspaceDialog()).toBeUndefined();
  });

  it("offers a machine lobby alongside the project editor without an active session", async () => {
    const plugin: MachinePluginStateMsg = { manifest: gearZeroHelpManifest as MachinePluginStateMsg["manifest"], enabled: true };
    const store = seed({ plugins: [plugin], broken: [], unreadable: [], installing: [] });
    store.getState().setMachinePlugins("m-1", [plugin], { supportedLevels: ["machine", "project", "session"] });
    openPluginStore("m-1"); mount(store);
    const openButton = await screen.findByRole("button", { name: "Open Gear Zero Assistant" });
    expect(openButton.textContent).toBe("Open");
    await userEvent.setup().click(openButton);
    expect(pluginEditor.open).toHaveBeenCalledWith(expect.objectContaining({ contributionId: "cadre.gear-zero-help.editor", machineId: "m-1" }), "m-1", "Gear Zero Assistant");
    expect(pluginEditor.open).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: expect.any(String) }), expect.anything(), expect.anything());
  });

  it.each([false, true])("uses project scope only when the daemon supports it (%s)", async (supportsProjectContext) => {
    const store = seed({ plugins: [enabled(true)], session: true });
    store.getState().applyEvent({ type: "project.list.result", projects: [{
      projectId: "p-1", machineId: "m-1", name: "Game", path: "/work/game", health: "ok",
      vcs: { kind: "none", config: {}, capabilities: { isolation: "none", branches: false, aheadBehind: false,
        merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" },
    }] });
    store.getState().setMachinePlugins("m-1", [enabled(true)], supportsProjectContext);
    openPluginStore("m-1");
    mount(store);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    expect(pluginEditor.open).toHaveBeenCalledTimes(1);
    expect(pluginEditor.open).toHaveBeenCalledWith(
      supportsProjectContext ? expect.not.objectContaining({ sessionId: "s-1" }) : expect.objectContaining({ sessionId: "s-1" }),
      "m-1", "Asset Studio",
    );
  });

  it("names both Sync editors and opens Arcade in the current project", async () => {
    const plugin: MachinePluginStateMsg = { manifest: gearZeroSyncManifest as MachinePluginStateMsg["manifest"], enabled: true };
    const store = seed({ plugins: [plugin], session: true });
    store.getState().applyEvent({ type: "project.list.result", projects: [{
      projectId: "p-1", machineId: "m-1", name: "Game", path: "/work/game", health: "ok",
      vcs: { kind: "none", config: {}, capabilities: { isolation: "none", branches: false, aheadBehind: false,
        merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" },
    }] });
    store.getState().setMachinePlugins("m-1", [plugin], true);
    openPluginStore("m-1"); mount(store);
    expect((await screen.findByRole("button", { name: "Open Gear Zero Sync" })).textContent).toBe("Gear Zero Sync");
    const arcade = await screen.findByRole("button", { name: "Open Gear Zero Arcade" });
    expect(arcade.textContent).toBe("Gear Zero Arcade");
    await userEvent.setup().click(arcade);
    expect(pluginEditor.open).toHaveBeenCalledWith(expect.objectContaining({ contributionId: "cadre.gear-zero-sync.arcade", machineId: "m-1", workspacePath: "/work/game" }), "m-1", "Gear Zero Arcade");
  });

  it("does not open a captured session after registration outlives the route and session", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    let finish!: (api: { open: typeof pluginEditor.open }) => void;
    pluginEditor.register.mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    openPluginStore("m-1");
    mount(store);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    act(() => {
      store.getState().setActiveSession(undefined);
      openWorkspacePage("search");
      finish({ open: pluginEditor.open });
    });
    await act(async () => { await Promise.resolve(); });

    expect(pluginEditor.open).not.toHaveBeenCalled();
    expect(getWorkspaceDialog()?.page).toBe("search");
  });

  it("uses the project when the chat ends while the plugin pane is registering", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    store.getState().setMachinePlugins("m-1", [enabled(true)], true);
    let finish!: (api: { open: typeof pluginEditor.open }) => void;
    pluginEditor.register.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    openPluginStore("m-1");
    mount(store);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    act(() => {
      // **Genuinely over** (#1157): dead *and* a subagent, which CADRE cannot resume on its own.
      // A dead root chat (Claude, Codex, or Antigravity) is resumable -- typing wakes it in place
      // -- so it is no longer "ended", and its plugin keeps the session anchor rather than being
      // rewritten to the project.
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: SESSION.sessionId, change: "ended",
        summary: { ...SESSION, status: "ended", state: "dead", parentSessionId: "s-parent" } });
      finish({ open: pluginEditor.open });
    });
    await waitFor(() => expect(pluginEditor.open).toHaveBeenCalledTimes(1));
    expect(pluginEditor.open).toHaveBeenCalledWith(expect.objectContaining({ machineId: "m-1", workspacePath: "/work/game" }), "m-1", "Asset Studio");
    expect(pluginEditor.open).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION.sessionId }), "m-1", "Asset Studio");
  });

  it("serializes editor opening against uninstall for the same plugin", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    let finish!: (api: { open: typeof pluginEditor.open }) => void;
    pluginEditor.register.mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    const write = vi.fn(async () => ({ plugins: [enabled(false)], broken: [], unreadable: [], installing: [] }));
    openPluginStore("m-1");
    mount(store, controller({ setMachinePluginEnabled: write }));

    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));

    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
    const uninstall = screen.getByRole("button", { name: "Uninstalling Asset Studio…" }) as HTMLButtonElement;
    expect(uninstall.disabled).toBe(true);
    await userEvent.setup().click(uninstall);
    expect(write).not.toHaveBeenCalled();

    act(() => finish({ open: pluginEditor.open }));
    await waitFor(() => expect(pluginEditor.open).toHaveBeenCalledTimes(1));
  });

  it("does not close a newer page when editor opening finishes late", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    let finish!: () => void;
    pluginEditor.open.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finish = resolve; }),
    );
    openPluginStore("m-1");
    mount(store);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    await waitFor(() => expect(pluginEditor.open).toHaveBeenCalledTimes(1));
    act(() => openWorkspacePage("search"));
    act(() => finish());
    await act(async () => { await Promise.resolve(); });

    expect(getWorkspaceDialog()?.page).toBe("search");
  });

  it("does not offer Open without a matching current session", async () => {
    mount(seed({ plugins: [enabled(true)], broken: [], unreadable: [], installing: [] }));
    await screen.findByRole("button", { name: "View details for Asset Studio" });

    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "View details for Asset Studio" }));
    expect(screen.getByText("Open a chat on Studio to use this plugin.")).toBeDefined();
  });

  /**
   * #643's capability, kept: this box's plugins are managed from a shared workspace, without
   * leaving it. What #682 adds is that the relay's machine is now *also* reachable, so the two are
   * offered side by side and the page says which one it is about.
   *
   * **The `setMachineAccess` call is the point of the test, not scenery.** The relay never lists
   * the reader's own machine, so once `GET /machines/access` has landed
   * `machineAccessState(undefined, relayScoped, "loaded")` is `"unknown"` and `isWritable` is
   * false. A `writable` rule that asked the relay about this box would lock every control here --
   * and would pass a version of this test that left the status at its default `"unasked"`, which
   * reads as `"checking"` and fails open.
   */
  it("manages local plugins without leaving the shared workspace, and says which machine it is about", async () => {
    const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId });
    store.getState().setMachines([{ machineId: "remote", name: "Remote", online: true, capabilities: [], lastSeenAt: "2026-09-07T00:00:00Z", plugins: [PLUGIN] }]);
    store.getState().setMachineAccess([{ machineId: "remote", permission: "write", manage: true }], SERVER.serverId);
    const activeController = controller({ switchContext: vi.fn(async () => { store.getState().setActiveScope({ contextId: "local" }); }) });
    localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => "m-1", controller: activeController });
    mount(store, activeController);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Install Asset Studio" }));
    expect(activeController.switchContext).not.toHaveBeenCalled();
    expect(store.getState().active.contextId).toBe(SERVER.serverId);
    expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
    expect(activeController.readMachinePlugins).not.toHaveBeenCalledWith("remote");
    expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true, undefined);

    // Two machines in reach, so the page offers the choice it used to hide -- and defaults to this
    // box, because no route and no chat named one.
    const picker = screen.getByRole("combobox", { name: "machine whose plugins to show" });
    expect(picker.textContent).toBe("Studio");
  });

  it("opens an installed remote editor while the local daemon is unavailable", async () => {
    const store = seed({ plugins: [enabled(true)], remote: true, session: true, remoteManage: false });
    const activeController = controller();
    localBridge.create.mockReturnValue({ load: async () => { throw new Error("Local unavailable"); }, dispose: vi.fn(), machineId: () => undefined, controller: activeController });
    mount(store, activeController);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    expect(pluginEditor.open).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "cadre.asset-studio", machineId: "m-1", sessionId: "s-1", contextId: SERVER.serverId }),
      "m-1", "Asset Studio");
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
    expect(store.getState().active.contextId).toBe(SERVER.serverId);
    await userEvent.setup().click(screen.getByRole("button", { name: "Uninstall Asset Studio" }));
    expect(store.getState().installedPlugins).not.toContain("cadre.asset-studio");
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
  });

  it("opens a remote editor whose older roster omits contribution scope", async () => {
    const legacy = JSON.parse(JSON.stringify(enabled(true))) as MachinePluginStateMsg;
    for (const contribution of legacy.manifest.contributions) Reflect.deleteProperty(contribution, "scope");
    const store = seed({ plugins: [legacy], remote: true, session: true });
    localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => undefined, controller: controller() });
    mount(store);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    expect(pluginEditor.open).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: "m-1", sessionId: "s-1", contextId: SERVER.serverId }),
      "m-1", "Asset Studio");
  });

  it("disables local installation for an app plugin advertised only by the remote machine", async () => {
    const remoteTheme = { ...THEME_PLUGIN, manifest: { ...THEME_PLUGIN.manifest, id: "remote-only-theme", name: "Remote Theme" } };
    // Desktop Pet is app-level too, but this build bundles it, so the remote roster listing it is
    // no obstacle to installing it here.
    const store = seed({ plugins: [enabled(true), remoteTheme, FUTURE_PLUGIN], remote: true, session: true });
    localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => undefined, controller: controller() });
    mount(store);
    expect(await screen.findByRole("button", { name: "Install Remote Theme" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Install Desktop Pet" })).toHaveProperty("disabled", false);
  });

  it("does not open a remote editor disabled on its target machine", async () => {
    const store = seed({ plugins: [enabled(false)], remote: true, session: true });
    store.getState().seedInstalledPlugins(["cadre.asset-studio"]);
    localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => undefined, controller: controller() });
    mount(store);
    await screen.findByRole("button", { name: "View details for Asset Studio" });
    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
  });

  /**
   * **The reverse of what #643 settled, deliberately.** This case used to assert that a relay
   * context with no local box fell back to the app-only catalog and offered nothing else --
   * `readMachinePlugins` never called, no Asset Studio row. That fallback *is* #682: it is what
   * left a viewer driving somebody else's machine with no way to open its editors. The page now
   * addresses the machine the workspace actually lists.
   *
   * The local connection still fails here, and that still means something -- that *this box* is out
   * of reach. What it must not do is describe the remote machine, which is up.
   */
  it("addresses the workspace's machine when this box has no local daemon", async () => {
    const store = seed({ plugins: [PLUGIN], remote: true });
    const activeController = controller();
    localBridge.create.mockReturnValue({ load: async () => { throw new Error("Local unavailable"); }, dispose: vi.fn(), machineId: () => undefined, controller: activeController });
    mount(store, activeController);

    // Read over the workspace's own controller: the local connection cannot reach this machine and
    // is not asked to -- `requireLocal` would refuse it.
    expect(await screen.findByRole("button", { name: "Install Asset Studio" })).toBeDefined();
    expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
    expect(activeController.switchContext).not.toHaveBeenCalled();
    expect(store.getState().active.contextId).toBe(SERVER.serverId);
    // A connection this page never needed is not this machine's problem to report.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Offline")).toBeNull();

    // `manage` on the relay's row is what the daemon's owner-only write gate maps to.
    await userEvent.setup().click(screen.getByRole("button", { name: "Install Asset Studio" }));
    expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true, undefined);
  });

  /**
   * The falsification of the gate above. `write` is not enough: a workspace member writes to the
   * machine's sessions and may not reconfigure the machine, and the daemon refuses anyone but its
   * owner -- so `manage` is the verdict this control follows.
   */
  it("offers no install on a relayed machine this viewer may not manage", async () => {
    const store = seed({ plugins: [PLUGIN], remote: true, remotePermission: "write", remoteManage: false });
    const activeController = controller();
    localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => undefined, controller: activeController });
    mount(store, activeController);
    const install = await screen.findByRole("button", { name: "Install Asset Studio" });
    expect((install as HTMLButtonElement).disabled).toBe(true);
    await userEvent.setup().click(install);
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
  });

  /** The app layer is nobody's machine, so it keeps working with no local daemon behind the page. */
  it("keeps app-level plugins installable with no local daemon", async () => {
    const store = seed({ plugins: [PLUGIN, FUTURE_PLUGIN], remote: true });
    const activeController = controller();
    localBridge.create.mockReturnValue({ load: async () => { throw new Error("Local unavailable"); }, dispose: vi.fn(), machineId: () => undefined, controller: activeController });
    mount(store, activeController);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install Desktop Pet" }));
    await user.click(screen.getByRole("button", { name: "Disable Desktop Pet" }));
    expect(store.getState().installedPlugins).toContain("cadre.desktop-pet");
    expect(store.getState().disabledAppPlugins).toContain("cadre.desktop-pet");
    await user.click(screen.getByRole("button", { name: "Enable Desktop Pet" }));
    await user.click(screen.getByRole("button", { name: "Uninstall Desktop Pet" }));
    expect(store.getState().installedPlugins).not.toContain("cadre.desktop-pet");
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
  });

  /**
   * Where a package came from is on its card, for the two sources a person can act on.
   * A bundled package cannot be uninstalled; a sideloaded one (a URL or a local directory) is theirs
   * to keep in step. A registry install is the ordinary case and says nothing, and so does a roster
   * from a daemon that predates packages and reports no `installed` at all.
   */
  it("badges bundled and sideloaded packages on their cards, and nothing for a registry install", async () => {
    const installed = (source: PluginInstalledMsg["source"]): PluginInstalledMsg =>
      ({ version: "0.2.0", source, installedAt: "2026-09-01T00:00:00Z", platform: "any" });
    const bundled: MachinePluginStateMsg = { ...enabled(true), installed: installed("bundled") };
    const sideloaded: MachinePluginStateMsg = { ...FUTURE_PLUGIN, enabled: true, installed: installed("path") };
    const fromRegistry: MachinePluginStateMsg = { ...THEME_PLUGIN, enabled: true, installed: installed("registry") };
    mount(seed({ plugins: [bundled, sideloaded, fromRegistry], broken: [], unreadable: [], installing: [] }));

    await screen.findByRole("button", { name: "View details for Asset Studio" });
    const cardOf = (name: string) => screen.getByRole("button", { name: `View details for ${name}` }).closest("li")!;
    expect(within(cardOf("Asset Studio")).getByText("Bundled")).toBeDefined();
    expect(within(cardOf("Desktop Pet")).getByText("Sideloaded")).toBeDefined();
    expect(within(cardOf("Gear Zero Theme")).queryByTestId("plugin-source-badge")).toBeNull();
    // Two badges on the page: one per plugin whose source a person can act on.
    expect(screen.getAllByTestId("plugin-source-badge")).toHaveLength(2);
  });

  it("wears no provenance badge for a roster whose daemon reports no install source", async () => {
    mount(seed({ plugins: [enabled(true), FUTURE_PLUGIN], broken: [], unreadable: [], installing: [] }));
    await screen.findByRole("button", { name: "View details for Asset Studio" });
    expect(screen.queryByTestId("plugin-source-badge")).toBeNull();
  });

  /**
   * A package directory the daemon found and refused is named, not dropped. Directory and reason are
   * the daemon's own words about the package, shown verbatim. The directory is **root-relative**
   * (`<id>/<version>`) because that is all the daemon sends -- a roster carries no absolute path, so
   * a relay collaborator learns nothing about the owner's disk from one. No action yet; that arrives
   * with the install command.
   */
  it("lists the directories the daemon could not load, with their reasons, above the catalogue", async () => {
    const broken: MachinePluginBrokenMsg[] = [
      { directory: "sprite-tools/0.4.0", reason: "manifest.json: contributions[0].entry must match frame/<name>.html" },
      { directory: "legacy-pixel/1.2.0", reason: "engines.cadre \">=1.0.0\" does not admit this CADRE (0.2.0)" },
    ];
    mount(seed({ plugins: [enabled(true)], broken }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    expect(within(section).getByText("Packages on Studio that could not be loaded or read.")).toBeDefined();
    const rows = within(section).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("sprite-tools/0.4.0").tagName).toBe("CODE");
    expect(within(rows[0]!).getByText("manifest.json: contributions[0].entry must match frame/<name>.html").tagName).toBe("CODE");
    expect(within(rows[1]!).getByText("legacy-pixel/1.2.0")).toBeDefined();
    // The section stands below the filters and the search box, and above the catalogue.
    const search = screen.getByRole("searchbox", { name: "Search plugins" });
    const catalog = screen.getByRole("list", { name: "Plugin Store" });
    expect(search.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(catalog) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows no Not loaded section when the daemon reports every directory loaded", async () => {
    mount(seed({ broken: [], plugins: [enabled(true)] }));
    await screen.findByRole("list", { name: "Plugin Store" });
    expect(screen.queryByRole("region", { name: "Not loaded" })).toBeNull();
  });

  /**
   * An entry this **client** could not read, in the same list and for the same reason.
   *
   * The daemon's `broken` and the reader's `unreadable` are two producers of one fact -- a plugin
   * that is not there -- so they share the section rather than each getting one. What differs is
   * what the card can say: a reader that refused a contribution kind has no directory (it is not the
   * party that opened the file) and sometimes no id either, so it is named by whatever the manifest
   * got far enough to give, and it offers **no Delete**, because a control that can only refuse is
   * worse than no control.
   */
  it("lists entries the reader could not read beside the daemon's, naming what it could and offering no Delete", async () => {
    const unreadable: MachinePluginUnreadableMsg[] = [
      { pluginId: "cadre.git", name: "Git", reason: "unknown-contribution" },
      { pluginId: "cadre.broken-one", reason: "malformed-manifest" },
      { reason: "missing-file" },
      { pluginId: "cadre.old", name: "Old", reason: "incompatible-engines" },
    ];
    mount(seed({ plugins: [enabled(true)], broken: [{ directory: "sprite-tools/0.4.0", reason: "manifest.json is not a plugin manifest" }], unreadable }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    const rows = within(section).getAllByRole("listitem");
    // One list, two producers: the daemon's directory row and four reader-side rows.
    expect(rows).toHaveLength(5);
    // In the reader's own language -- English here -- rather than a raw enum or a key.
    expect(within(rows[0]!).getByText("Made for a newer version of CADRE — update to read this package.")).toBeDefined();
    expect(within(rows[1]!).getByText("This package's manifest could not be read.")).toBeDefined();
    expect(within(rows[2]!).getByText("This package is missing a file its manifest names.")).toBeDefined();
    expect(within(rows[3]!).getByText("This package needs a different version of CADRE.")).toBeDefined();
    // Named by what the document gave up: name first, then the id only where there is also a name;
    // and the last resort for an entry that could not say which plugin it was.
    expect(within(rows[0]!).getByText("Git")).toBeDefined();
    expect(within(rows[0]!).getByText("cadre.git")).toBeDefined();
    expect(within(rows[1]!).getByText("cadre.broken-one")).toBeDefined();
    expect(within(rows[2]!).getByText("A plugin")).toBeDefined();
    // No Delete on any reader-side row: this page has no directory to send, and the daemon is the
    // only party that knows which one it was. The daemon's own row still has its own.
    expect(within(rows[0]!).queryByRole("button")).toBeNull();
    expect(within(rows[3]!).queryByRole("button")).toBeNull();
    expect(within(rows[4]!).getByRole("button", { name: /Delete .*sprite-tools/ })).toBeDefined();
  });

  /**
   * A category is a string a peer chose, and the set is open -- so the lookup that turns it into a
   * sentence must not read the object's prototype. `toString` once resolved to
   * `Object.prototype.toString` and the translator threw mid-render, taking the whole Store down over
   * one word; `__proto__` rendered as `[object Object]`. Both now read as `other`, like any category
   * this build has never heard of.
   */
  it("reads a category it does not know -- including a prototype name -- as `other`, without crashing", async () => {
    const unreadable: MachinePluginUnreadableMsg[] = [
      { pluginId: "cadre.a", name: "A", reason: "toString" },
      { pluginId: "cadre.b", name: "B", reason: "__proto__" },
      { pluginId: "cadre.c", name: "C", reason: "signature-mismatch" },
    ];
    mount(seed({ plugins: [enabled(true)], unreadable }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    expect(within(section).getAllByText("This package could not be read.")).toHaveLength(3);
    expect(within(section).queryByText(/object Object|function/)).toBeNull();
  });

  /**
   * #1118: the list is a peer's to make long, so the page draws a window of it and counts the rest
   * rather than rendering every row -- and says how many it did not show, so the count is not lost.
   */
  it("draws a window of a long unreadable list and says how many it did not show", async () => {
    const unreadable: MachinePluginUnreadableMsg[] = Array.from({ length: 255 }, (_, n) => ({
      pluginId: `cadre.future-${n}`,
      name: `Future ${n}`,
      reason: "unknown-contribution",
    }));
    mount(seed({ plugins: [enabled(true)], unreadable }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    expect(within(section).getAllByText("Made for a newer version of CADRE — update to read this package.")).toHaveLength(20);
    expect(within(section).getByTestId("plugin-store-unreadable-more").textContent).toBe(
      "And 235 more entries that could not be read.",
    );
    expect(within(section).queryByText("Future 20")).toBeNull();
  });

  /**
   * #1196: `broken` rows each carry a Delete, so the window is an expander rather than a cut -- the
   * rest are one click away, and every Delete is reachable once they are shown.
   */
  it("draws a window of a long broken list, and the expander shows every row and its Delete", async () => {
    const broken = Array.from({ length: 30 }, (_, n) => ({ directory: `pkg-${n}/1.0.0`, reason: "manifest.json could not be read" }));
    mount(seed({ plugins: [enabled(true)], broken }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    expect(within(section).getAllByRole("button", { name: /Delete .*pkg-/ })).toHaveLength(20);
    const more = within(section).getByTestId("plugin-store-broken-more");
    expect(more.textContent).toBe("Show 10 more packages that could not be loaded");

    act(() => more.click());
    expect(within(section).getAllByRole("button", { name: /Delete .*pkg-/ })).toHaveLength(30);
    expect(within(section).queryByTestId("plugin-store-broken-more")).toBeNull();
  });

  it("deletes a row the expander revealed, through the same confirmation", async () => {
    const broken = Array.from({ length: 30 }, (_, n) => ({ directory: `pkg-${n}/1.0.0`, reason: "manifest.json could not be read" }));
    const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));
    mount(seed({ plugins: [enabled(true)], broken }), controller({ uninstallMachinePlugin: uninstall }));
    const user = userEvent.setup();

    await user.click(await screen.findByTestId("plugin-store-broken-more"));
    await user.click(screen.getByRole("button", { name: "Delete the package directory pkg-25/1.0.0 from this machine" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete from this machine" });
    expect(within(dialog).getByText("pkg-25/1.0.0 will be removed from Studio.")).toBeDefined();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(uninstall).toHaveBeenCalledWith("m-1", { directory: "pkg-25/1.0.0" });
  });

  it("starts collapsed again on another machine", async () => {
    const broken = Array.from({ length: 30 }, (_, n) => ({ directory: `pkg-${n}/1.0.0`, reason: "manifest.json could not be read" }));
    const store = seed({ plugins: [PLUGIN], broken, unreadable: [], installing: [] });
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN], pluginsBroken: broken },
      { machineId: "m-2", name: "Render Box", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN], pluginsBroken: broken },
    ]);
    mount(store);
    const user = userEvent.setup();

    await user.click(await screen.findByTestId("plugin-store-broken-more"));
    expect(screen.queryByTestId("plugin-store-broken-more")).toBeNull();

    await pickOption(user, screen.getByRole("combobox", { name: "machine whose plugins to show" }), "Render Box");
    expect(await screen.findByTestId("plugin-store-broken-more")).toBeDefined();
  });

  it("draws a short unreadable list whole, with no count line", async () => {
    mount(seed({ plugins: [enabled(true)], unreadable: [{ pluginId: "cadre.a", name: "A", reason: "missing-file" }] }));
    const section = await screen.findByRole("region", { name: "Not loaded" });
    expect(within(section).queryByTestId("plugin-store-unreadable-more")).toBeNull();
  });

  it("counts the rest in Chinese too", async () => {
    await changeLocale("zh-CN");
    try {
      const unreadable: MachinePluginUnreadableMsg[] = Array.from({ length: 21 }, (_, n) => ({
        pluginId: `cadre.future-${n}`,
        name: `Future ${n}`,
        reason: "unknown-contribution",
      }));
      mount(seed({ plugins: [enabled(true)], unreadable }));
      expect((await screen.findByTestId("plugin-store-unreadable-more")).textContent).toBe("另有 1 个条目无法读取。");
    } finally {
      await act(async () => {
        await changeLocale(DEFAULT_LOCALE);
      });
    }
  });

  /**
   * The daemon's own refusals carry a category too, and under a Chinese UI the row is otherwise
   * English prose. So the category is shown first, in the reader's language, and the daemon's
   * sentence after it, verbatim -- it carries the file name a person needs. A daemon too old to send
   * a category renders as it always did.
   */
  it("shows the daemon's category above its own sentence, and nothing extra when it sent none", async () => {
    mount(seed({
      plugins: [enabled(true)],
      broken: [
        { directory: "legacy/1.0.0", reason: "needs CADRE >=9.0.0 and this daemon is 0.2.19", category: "incompatible-engines" },
        { directory: "older/1.0.0", reason: "manifest.json could not be read" },
      ],
    }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    const [legacy, older] = within(section).getAllByRole("listitem");
    expect(within(legacy!).getByText("This package needs a different version of CADRE.")).toBeDefined();
    expect(within(legacy!).getByText("needs CADRE >=9.0.0 and this daemon is 0.2.19")).toBeDefined();
    // No category, no category line: exactly the directory, the sentence and the Delete.
    expect(within(older!).queryByText(/This package/)).toBeNull();
  });

  it("shows no Not loaded section when the reader could read everything", async () => {
    mount(seed({ broken: [], unreadable: [], plugins: [enabled(true)] }));
    await screen.findByRole("list", { name: "Plugin Store" });
    expect(screen.queryByRole("region", { name: "Not loaded" })).toBeNull();
  });

  /**
   * The **package** layer: files on a machine, added and deleted through the daemon.
   *
   * Named apart from upstream's Install/Uninstall on purpose, and the last case in this block is the
   * regression that naming split exists to prevent -- so it checks the *old* controls, which this
   * work did not touch, still send exactly what they sent before.
   */
  describe("packages", () => {
    /** The confirmation's own wording, checked here as well as in the dialog's test: the page must route through it. */
    const PERMISSION_SENTENCE =
      "This release grants every permission a plugin declares — including session and git data — and mostly does not enforce them: it does not check which data permissions a plugin declared, so one declaring session data can still read git data. It does refuse every data method to a plugin declaring no data permission at all. A plugin's actions on a chat go through a confirmation you see first, and you can turn those confirmations off in Settings. Neither covers a plugin that runs a background service: it runs with the same access as the daemon. Every turn a plugin sends into a chat is labelled as coming from that plugin — including when the confirmations above are turned off; the label records who acted, so the bypass skips the question and not the record.";

    /**
     * A roster the daemon would answer an install with: the plugin that was already there, plus the
     * new one -- and `installed`, which is the daemon naming the package it just put there rather
     * than leaving the page to work it out from the two rosters.
     */
    const afterInstall = {
      plugins: [PLUGIN, SIDELOADED],
      broken: [],
      unreadable: [],
      installing: [],
      installed: { pluginId: "hello-frame", version: "1.0.0" },
    };

    it("offers no Add from file… in a plain browser tab, where there is no dialog to open", async () => {
      mount(seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));
      await screen.findByRole("button", { name: "View details for Asset Studio" });
      expect(screen.queryByRole("button", { name: "Add a plugin package from a file on this machine" })).toBeNull();
      // A URL costs the daemon nothing but a fetch, so that one is offered either way.
      expect(screen.getByRole("button", { name: "Add a plugin package from a URL" })).toBeDefined();
    });

    /** A path picked here names a file on *this* disk, which the machine across a relay has never seen. */
    it("offers no Add from file… for a machine that is not the local one, even in a packaged window", async () => {
      openPluginStore();
      withTauriBridge();
      mount(seed({ plugins: [PLUGIN], remote: true }));
      await screen.findByRole("button", { name: "View details for Asset Studio" });
      expect(screen.queryByRole("button", { name: "Add a plugin package from a file on this machine" })).toBeNull();
      expect(screen.getByRole("button", { name: "Add a plugin package from a URL" })).toBeDefined();
    });

    /**
     * The whole file path: pick, confirm, send -- and then record the app layer, which is the half
     * that has no visible symptom of its own. A package installed and enabled but not recorded
     * app-wide is offered by no surface in the product, which reads as an install that failed.
     */
    it("adds a picked archive after the confirmation, and records the app layer as well", async () => {
      withTauriBridge();
      archive.pick.mockResolvedValue("C:\\Users\\ann\\Downloads\\hello-frame-1.0.0.tgz");
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const install = vi.fn(async () => {
        store.getState().setMachinePlugins("m-1", afterInstall.plugins);
        return afterInstall;
      });
      mount(store, controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));

      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("hello-frame-1.0.0.tgz")).toBeDefined();
      expect(within(dialog).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
      // Nothing has left yet: the dialog is the consent, not a progress report.
      expect(install).not.toHaveBeenCalled();

      await user.click(within(dialog).getByRole("button", { name: "Add" }));
      expect(install).toHaveBeenCalledWith("m-1", { kind: "path", path: "C:\\Users\\ann\\Downloads\\hello-frame-1.0.0.tgz" });
      // An open Radix dialog aria-hides the page behind it, so the page's own state is only readable
      // once this has gone.
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(store.getState().installedPlugins).toContain("hello-frame"));
      // And only the new one: a plugin the person had deliberately not installed app-wide stays out.
      expect(store.getState().installedPlugins).toEqual(["hello-frame"]);
    });

    /**
     * **The widening re-confirmation (spec 2026-09-30 §5.3).**
     *
     * The daemon compares the two declarations and answers with `permissionsChanged`; this page's job
     * is the second screen and the enable that answers it. Every case here is one the rule turns on:
     * an addition re-raises and the plugin stays off until it is answered; answering **Yes** turns it
     * on; answering **No** leaves it off and does not undo the install; an unchanged declaration is
     * an ordinary add with no second screen at all.
     */
    describe("a declaration that changed", () => {
      /**
       * What the daemon answers a widening install with: the package **at the new version, with the
       * new declaration, switched off**. Kept consistent with `installed` on purpose — a roster that
       * disagreed with its own `installed` field would be testing a daemon that does not exist.
       */
      const WIDENED: MachinePluginStateMsg = {
        ...SIDELOADED,
        manifest: { ...SIDELOADED.manifest, version: "1.1.0", permissions: ["data:sessions", "data:git"] },
        enabled: false,
      };
      const CHANGED: MachinePluginsSnapshot = {
        plugins: [PLUGIN, WIDENED],
        broken: [],
        unreadable: [],
        installing: [],
        installed: {
          pluginId: "hello-frame",
          version: "1.1.0",
          replaced: "1.0.0",
          permissionsChanged: true,
          addedPermissions: ["data:sessions", "data:git"] as const,
          question: "q-1",
        },
      };

      /** Pick an archive and press Add, leaving the install's own confirmation behind. */
      async function addThroughTheFirstDialog(
        store: ReturnType<typeof seed>,
        install: Controller["installMachinePlugin"] = vi.fn(async () => CHANGED),
      ) {
        withTauriBridge();
        archive.pick.mockResolvedValue("C:\\Users\\ann\\Downloads\\hello-frame-1.1.0.tgz");
        const setEnabled = vi.fn(async () => ({ plugins: CHANGED.plugins, broken: [], unreadable: [], installing: [] }));
        mount(store, controller({ installMachinePlugin: install, setMachinePluginEnabled: setEnabled }));
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));
        await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Add" }));
        return { user, setEnabled, install };
      }

      it("shows the added permissions and leaves the plugin off until it is answered", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        const { setEnabled } = await addThroughTheFirstDialog(store);

        const raised = await screen.findByRole("dialog");
        expect(within(raised).getByText("This update changes what the plugin may do")).toBeDefined();
        // **The delta, and only the delta** -- the labels the Store's own card uses.
        const added = within(raised).getByTestId("plugin-install-added");
        expect(added.textContent).toBe("Session dataGit data");
        // The package is on the machine, so the app-wide record still landed -- the unresolved
        // question is whether it may *run*, which is the machine bit.
        expect(store.getState().installedPlugins).toContain("hello-frame");
        // Nothing has been enabled: the dialog is the answer, not a progress report.
        expect(setEnabled).not.toHaveBeenCalled();
      });

      it("enables the plugin when the person answers yes", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        const { user, setEnabled } = await addThroughTheFirstDialog(store);

        const raised = await screen.findByRole("dialog");
        await user.click(within(raised).getByRole("button", { name: "Turn it on" }));

        // **Bound to the question the screen was raised for.** Another window can install again while
        // this dialog is up, and an answer carrying only the plugin id would enable that declaration —
        // so the question id travels with the answer and the daemon refuses one that is no longer open.
        await waitFor(() => expect(setEnabled).toHaveBeenCalledWith("m-1", "hello-frame", true, "q-1"));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      });

      it("leaves the plugin off when the person answers no, and undoes nothing", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        const { user, setEnabled } = await addThroughTheFirstDialog(store);

        const raised = await screen.findByRole("dialog");
        await user.click(within(raised).getByRole("button", { name: "Leave it off" }));

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        /*
          **And the "no" is *sent*.** The plugin is already off, so no state change is needed -- but
          the daemon is holding the question open until it hears an answer, and an early return left
          it open forever: every later install of that package re-raised a screen the person had
          already dealt with. Asserted as a call rather than as the absence of one, because the
          absence is the bug this case used to enshrine.
        */
        await waitFor(() => expect(setEnabled).toHaveBeenCalledWith("m-1", "hello-frame", false, "q-1"));
        // And the package is still recorded app-wide: declining is not an uninstall, which is the
        // distinction the button's wording exists to make.
        expect(store.getState().installedPlugins).toContain("hello-frame");
      });

      /**
       * **A failed answer leaves the screen up**, so the person has something to answer with.
       *
       * Closing it first and reporting the failure afterwards would leave the daemon still holding
       * the question with no dialog on screen — the person is told something went wrong and given
       * nothing to retry. Found by an independent review.
       */
      it("keeps the screen up when the answer fails, so it can be given again", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        const failing = vi.fn(async () => {
          throw new Error("no connection to m-1 yet");
        });
        withTauriBridge();
        archive.pick.mockResolvedValue("C:\\Users\\ann\\Downloads\\hello-frame-1.1.0.tgz");
        mount(store, controller({
          installMachinePlugin: vi.fn(async () => CHANGED),
          setMachinePluginEnabled: failing,
          // The re-read after the failure still shows the plugin as the screen describes it.
          readMachinePlugins: vi.fn(async () => CHANGED),
        }));
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));
        await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Add" }));

        const raised = await screen.findByRole("dialog");
        await user.click(within(raised).getByRole("button", { name: "Turn it on" }));

        // Still open, and the reason is on the page beside it.
        await waitFor(() => expect(screen.getByRole("dialog")).toBeDefined());
        expect(screen.getByRole("dialog").textContent).toContain("This update changes what the plugin may do");
        await waitFor(() => expect(screen.getByText(/no connection to m-1 yet/)).toBeDefined());
      });

      /**
       * **A stale answer closes the dialog instead of trapping the person in it.** Another window
       * replaced the package, so the daemon refuses the answer — and every button would resend the
       * same dead question. The roster is re-read, the plugin is no longer what this screen
       * describes, and the screen goes; the refusal stays on the page saying why. Found by an
       * independent review.
       */
      it("closes the screen when the answer is refused because the package changed", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        const replaced = { ...SIDELOADED, manifest: { ...SIDELOADED.manifest, version: "1.2.0" } };
        withTauriBridge();
        archive.pick.mockResolvedValue("C:\\Users\\ann\\Downloads\\hello-frame-1.1.0.tgz");
        mount(store, controller({
          installMachinePlugin: vi.fn(async () => CHANGED),
          setMachinePluginEnabled: vi.fn(async () => {
            throw new Error("hello-frame has changed since that screen was shown, so the answer was not applied.");
          }),
          readMachinePlugins: vi.fn(async () => ({ plugins: [PLUGIN, replaced], broken: [], unreadable: [], installing: [] })),
        }));
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));
        await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Add" }));
        await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Turn it on" }));

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(screen.getByText(/has changed since that screen was shown/)).toBeDefined();
      });

      /**
       * **A plugin the daemon is holding re-raises the screen when the Store is opened.**
       *
       * The dialog is React state and dies with the window. Without this, somebody who closed the
       * Store between the install and the answer would come back to a plugin that is disabled, with
       * an Enable button the daemon refuses (the answer must name the open question) and nothing on
       * screen to explain it. The roster is where the daemon publishes the question.
       */
      it("re-raises the screen for a plugin the roster reports as held", async () => {
        const held = { ...WIDENED, question: "q-held" };
        const store = seed({ plugins: [PLUGIN, held], broken: [], unreadable: [], installing: [] });
        // The store's own machine row carries the held plugin; the effect reads the roster from there.
        mount(store, controller({
          readMachinePlugins: vi.fn(async () => ({ plugins: [PLUGIN, held], broken: [], unreadable: [], installing: [] })),
        }));
        store.getState().setMachinePlugins("m-1", [PLUGIN, held]);

        const raised = await screen.findByRole("dialog");
        expect(within(raised).getByText("This update changes what the plugin may do")).toBeDefined();
        // No source line: this screen is about a package already on the machine.
        expect(within(raised).queryByText("Source")).toBeNull();
      });

      it("answers a held plugin's question with the id the roster reports", async () => {
        const held = { ...WIDENED, question: "q-held" };
        const store = seed({ plugins: [PLUGIN, held], broken: [], unreadable: [], installing: [] });
        const setEnabled = vi.fn(async () => ({ plugins: [PLUGIN, held], broken: [], unreadable: [], installing: [] }));
        mount(store, controller({
          readMachinePlugins: vi.fn(async () => ({ plugins: [PLUGIN, held], broken: [], unreadable: [], installing: [] })),
          setMachinePluginEnabled: setEnabled,
        }));
        store.getState().setMachinePlugins("m-1", [PLUGIN, held]);
        const user = userEvent.setup();
        await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Turn it on" }));

        await waitFor(() => expect(setEnabled).toHaveBeenCalledWith("m-1", "hello-frame", true, "q-held"));
      });

      it("raises no second screen for an install whose declaration did not change", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        // The daemon said the set is unchanged, so the first dialog is the whole exchange.
        const { install, setEnabled } = await addThroughTheFirstDialog(
          store,
          vi.fn(async (): Promise<MachinePluginsSnapshot> => ({ ...afterInstall, installed: { ...afterInstall.installed, permissionsChanged: false } })),
        );
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(install).toHaveBeenCalledTimes(1);
        expect(setEnabled).not.toHaveBeenCalled();
      });

      it("raises no second screen against a daemon that does not report the comparison", async () => {
        // `permissionsChanged` absent is a daemon from before the rule. A client does not invent a
        // security question its daemon did not ask.
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        await addThroughTheFirstDialog(store, vi.fn(async () => afterInstall));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      });

      it("says 'no longer asks' and lists nothing when the declaration shrank", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        const { user } = await addThroughTheFirstDialog(
          store,
          vi.fn(async (): Promise<MachinePluginsSnapshot> => ({
            ...CHANGED,
            installed: {
              pluginId: CHANGED.installed!.pluginId,
              version: CHANGED.installed!.version,
              replaced: CHANGED.installed!.replaced,
              permissionsChanged: true,
              addedPermissions: [] as [],
            },
          })),
        );
        const raised = await screen.findByRole("dialog");
        // A removal raises on the same rule, so the screen is up...
        expect(within(raised).getByText(/no longer asks/)).toBeDefined();
        // ...and there is no list of additions, because nothing was added.
        expect(within(raised).queryByTestId("plugin-install-added")).toBeNull();
        await user.click(within(raised).getByRole("button", { name: "Leave it off" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      });

      it("closes the second screen when the page's machine changes under it", async () => {
        const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
        await addThroughTheFirstDialog(store);
        await screen.findByRole("dialog");
        // The answer sends to whichever machine the page shows now, so a machine change must close it
        // -- the same reason the first dialog closes (`read`). The machine here is a *different* one
        // the relay listed, which is the case `read`'s generation covers.
        act(() => {
          store.getState().setMachines([{
            machineId: "m-2", name: "Laptop", online: true, capabilities: [],
            lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN],
          }]);
        });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      });
    });

    /**
     * **An explicit Add records the app layer whatever the prior state was.** This is the case that
     * made it a rule rather than a difference.
     *
     * A person has a bundled plugin, uninstalls it app-wide, then sideloads a newer version of it by
     * hand. Recording the app layer *by difference* -- whatever the roster now holds that it did not
     * before -- does nothing here, because the id was there all along as the bundled copy. So the
     * package landed, the machine bit was set, the newer version shadowed the bundled one, and
     * **nothing anywhere offered it**: no visible change at all, which reads exactly like an install
     * that silently failed.
     *
     * The distinction: a record made by difference is an inference, but clicking *Add from file…* is
     * an explicit request for that package to be usable. Take the unconditional record out of
     * `addPackage` and this case goes red.
     */
    it("offers a sideloaded upgrade of a bundled plugin the person had uninstalled app-wide", async () => {
      withTauriBridge();
      archive.pick.mockResolvedValue("C:\\Users\\ann\\Downloads\\asset-studio-0.3.0.tgz");
      // Enabled on the machine, so the first roster seeded it app-wide as an existing user's would.
      const store = seed({ plugins: [{ ...PLUGIN, enabled: true }], broken: [], unreadable: [], installing: [] });
      expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]);
      // ...and then the person took it off app-wide, which is the state the bug needed.
      store.getState().setPluginInstalled("cadre.asset-studio", false);
      expect(store.getState().installedPlugins).toEqual([]);

      // The roster afterwards holds the *same id* -- now a sideloaded 0.3.0 shadowing the bundled
      // 0.2.0 -- so no difference between the two rosters names it.
      const upgraded: MachinePluginStateMsg = {
        ...PLUGIN,
        enabled: true,
        manifest: { ...PLUGIN.manifest, version: "0.3.0" },
        installed: { version: "0.3.0", source: "path", installedAt: "2026-09-09T01:00:00Z", platform: "any" },
        shadowed: { version: "0.2.0" },
      };
      const install = vi.fn(async () => {
        store.getState().setMachinePlugins("m-1", [upgraded]);
        return {
          plugins: [upgraded],
          broken: [],
          unreadable: [],
          installing: [],
          installed: { pluginId: "cadre.asset-studio", version: "0.3.0", replaced: "0.2.0" },
        };
      });
      mount(store, controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Add" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]));
      // And the page says so: the strip of installed plugins is what "offered" looks like here.
      expect(screen.getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
    });

    /**
     * The picker *failing* is not the picker being dismissed, and the two must not look alike.
     *
     * `pickPluginArchive` resolves `null` for both of the ordinary "nothing to do" answers, so a
     * rejection is the host itself unable to open a dialog. Without a `catch` the promise rejects
     * into `void`: the button does nothing at all and the only trace is an unhandled rejection in a
     * console the person does not have.
     */
    it("reports a file dialog the host could not open, rather than doing nothing", async () => {
      withTauriBridge();
      archive.pick.mockRejectedValue(new Error("the file dialog could not be opened"));
      const active = mount(seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));

      await userEvent.setup().click(
        await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }),
      );

      expect((await screen.findByRole("alert")).textContent).toContain("the file dialog could not be opened");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(active.installMachinePlugin).not.toHaveBeenCalled();
    });

    /**
     * *Revert to bundled* is decided by `shadowed` **alone**.
     *
     * Whether a plugin is offered anywhere (the app-wide record) has nothing to do with which files
     * a delete would leave behind. Gating the revert branch on it put *Delete package* on a shadowed
     * card whose plugin happened to be app-uninstalled — and its confirmation then omitted the one
     * thing the reader needs to know, which is that the bundled version comes back.
     */
    it("still offers Revert to bundled for a shadowed package the plugin is not installed app-wide for", async () => {
      const shadowing: MachinePluginStateMsg = { ...SIDELOADED, enabled: false, shadowed: { version: "0.9.0" } };
      const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));
      // `enabled: false`, so `seed` records nothing app-wide: this is the app-uninstalled case.
      const store = seed({ plugins: [shadowing], broken: [], unreadable: [], installing: [] });
      expect(store.getState().installedPlugins).toEqual([]);
      mount(store, controller({ uninstallMachinePlugin: uninstall }));
      const user = userEvent.setup();

      const revert = await screen.findByRole("button", { name: "Revert Hello Frame to the bundled version on this machine" });
      expect(screen.queryByRole("button", { name: "Delete Hello Frame's package from this machine" })).toBeNull();

      await user.click(revert);
      const dialog = await screen.findByRole("dialog", { name: "Revert to bundled" });
      expect(within(dialog).getByText(/the bundled version loads again/)).toBeDefined();
      await user.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(uninstall).toHaveBeenCalledWith("m-1", { pluginId: "hello-frame" });
    });

    /**
     * Changing the machine under an open confirmation closes it, and frees the Add controls.
     *
     * Two failures in one gesture, both from state that outlived the machine it was about.
     * `pendingSource` carries no machine and `addPackage` sends to whichever machine the page shows
     * *now*, so confirming after a switch would put this machine's local path on the other one — and
     * against a dialog that named the first by name. Meanwhile the generation guard that stops a
     * stale answer from being applied also skips the `finally` that clears "Adding…", so nothing
     * would ever re-enable the buttons.
     */
    /**
     * The page's machine changes under an open confirmation: the relay stops listing Studio and the
     * page falls to the next machine the context knows. A picker moved by hand is the same change by
     * another route.
     */
    function switchMachine(store: ReturnType<typeof seed>) {
      act(() => {
        store.getState().setMachines([{
          machineId: "m-2", name: "Laptop", online: true, capabilities: [],
          lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN],
        }]);
      });
    }

    /** Open the URL prompt and get as far as the confirmation, which needs no host and no locality. */
    async function confirmationForUrl(user: ReturnType<typeof userEvent.setup>) {
      await user.click(await screen.findByRole("button", { name: "Add a plugin package from a URL" }));
      await user.type(screen.getByRole("textbox", { name: "Package URL" }), "https://example.com/hello.tgz");
      await user.click(screen.getByRole("button", { name: "Add" }));
      return screen.findByRole("dialog");
    }

    it("closes a pending confirmation when the machine changes, rather than confirming onto the new one", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const active = mount(store);
      const user = userEvent.setup();

      const dialog = await confirmationForUrl(user);
      // The confirmation named this machine, which is the promise it made to the reader.
      expect(within(dialog).getByText(/Studio/)).toBeDefined();

      switchMachine(store);

      // Gone, rather than standing over a machine it was never about -- so there is no Add left to
      // press, and nothing can have been sent to a machine the reader did not confirm.
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(active.installMachinePlugin).not.toHaveBeenCalled();
    });

    /**
     * And the Add controls come back when the machine changes under an install still in flight.
     *
     * The generation guard that stops a stale answer from being applied also skips the `finally` that
     * clears "Adding…" -- correctly, since that answer is about another machine -- which means
     * nothing else would ever put the controls back and the page would sit disabled behind an install
     * whose end nobody can report.
     */
    it("frees the Add controls when the machine changes under an install in flight", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      // Never resolves: the install is on the wire for the whole test, which is the state under test.
      const install = vi.fn(() => new Promise<MachinePluginsSnapshot>(() => {}));
      mount(store, controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      const dialog = await confirmationForUrl(user);
      await user.click(within(dialog).getByRole("button", { name: "Add" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(install).toHaveBeenCalledTimes(1);
      const urlButton = () => screen.getByRole("button", { name: "Add a plugin package from a URL" }) as HTMLButtonElement;
      expect(urlButton().disabled).toBe(true);

      switchMachine(store);

      await waitFor(() => expect(urlButton().disabled).toBe(false));
      // Still exactly one: the switch freed the controls without re-sending anything.
      expect(install).toHaveBeenCalledTimes(1);
    });

    /** A dismissed dialog is not an install, and not an error either. */
    it("confirms nothing when the file dialog was dismissed", async () => {
      withTauriBridge();
      archive.pick.mockResolvedValue(null);
      const install = vi.fn(async () => afterInstall);
      mount(seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }), controller({ installMachinePlugin: install }));

      await userEvent.setup().click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));

      await waitFor(() => expect(archive.pick).toHaveBeenCalled());
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(install).not.toHaveBeenCalled();
    });

    /** Validated on this side, and refused inline: a URL the schema would reject never reaches the wire. */
    it("refuses a URL it cannot send, beside the box, without asking the daemon", async () => {
      const install = vi.fn(async () => afterInstall);
      mount(seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }), controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Add a plugin package from a URL" }));
      const box = screen.getByRole("textbox", { name: "Package URL" });

      await user.type(box, "file:///etc/passwd");
      await user.click(screen.getByRole("button", { name: "Add" }));
      expect(screen.getByRole("alert").textContent).toBe("Only http and https URLs can be added.");
      expect(install).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();

      await user.clear(box);
      await user.type(box, "example.com/p.tgz");
      await user.click(screen.getByRole("button", { name: "Add" }));
      expect(screen.getByRole("alert").textContent).toBe("That is not a URL CADRE can read.");
      expect(install).not.toHaveBeenCalled();
    });

    it("adds a valid URL through the same confirmation, trimmed and otherwise as typed", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const install = vi.fn(async () => {
        store.getState().setMachinePlugins("m-1", afterInstall.plugins);
        return afterInstall;
      });
      mount(store, controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Add a plugin package from a URL" }));
      // Userinfo and query survive: the daemon strips those only from what it *records*.
      await user.type(screen.getByRole("textbox", { name: "Package URL" }), "  https://dee:t@example.com/hello.tgz?k=v  ");
      await user.click(screen.getByRole("button", { name: "Add" }));

      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("https://dee:t@example.com/hello.tgz?k=v")).toBeDefined();
      expect(within(dialog).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
      await user.click(within(dialog).getByRole("button", { name: "Add" }));

      expect(install).toHaveBeenCalledWith("m-1", { kind: "url", url: "https://dee:t@example.com/hello.tgz?k=v" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(store.getState().installedPlugins).toContain("hello-frame"));
    });

    /** The daemon's refusal goes to the page's own error line, not to a second surface of its own. */
    it("shows a refused add on the page's error line", async () => {
      mount(
        seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }),
        controller({ installMachinePlugin: vi.fn(async () => { throw new Error("only the machine's owner can install a plugin"); }) }),
      );
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Add a plugin package from a URL" }));
      await user.type(screen.getByRole("textbox", { name: "Package URL" }), "https://example.com/p.tgz");
      await user.click(screen.getByRole("button", { name: "Add" }));
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Add" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect((await screen.findByRole("alert")).textContent).toContain("only the machine's owner");
    });

    it("deletes an installed package by its plugin id, after a confirmation that says where from", async () => {
      const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));
      mount(seed({ plugins: [PLUGIN, SIDELOADED], broken: [], unreadable: [], installing: [] }), controller({ uninstallMachinePlugin: uninstall }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Delete Hello Frame's package from this machine" }));
      const dialog = await screen.findByRole("dialog", { name: "Delete from this machine" });
      expect(within(dialog).getByText(/Hello Frame will be removed from Studio/)).toBeDefined();
      expect(uninstall).not.toHaveBeenCalled();

      await user.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(uninstall).toHaveBeenCalledWith("m-1", { pluginId: "hello-frame" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    /** A bundled package cannot be deleted -- the daemon refuses to delete out of its own tree -- and
     *  neither can one from a daemon that reports no `installed` at all, which cannot be asked. */
    it("offers no Delete package for a bundled package, nor for a roster that reports no source", async () => {
      const bundled: MachinePluginStateMsg = {
        ...enabled(true),
        installed: { version: "0.2.0", source: "bundled", installedAt: "2026-09-01T00:00:00Z", platform: "any" },
      };
      mount(seed({ plugins: [bundled, { ...FUTURE_PLUGIN, enabled: true }], broken: [], unreadable: [], installing: [] }));
      await screen.findByRole("button", { name: "View details for Asset Studio" });
      expect(screen.queryByRole("button", { name: /Delete .*package from this machine/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /Revert/ })).toBeNull();
    });

    /**
     * Same command, different sentence. A package that shadows a bundled twin is *reverted* rather
     * than deleted, because deleting it is how the bundled version comes back -- and that is only
     * true when the daemon says something is shadowed.
     */
    it("offers Revert to bundled only for a package that shadows one, and deletes by id", async () => {
      const shadowing: MachinePluginStateMsg = { ...SIDELOADED, shadowed: { version: "0.9.0" } };
      const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] }));
      mount(seed({ plugins: [shadowing], broken: [], unreadable: [], installing: [] }), controller({ uninstallMachinePlugin: uninstall }));
      const user = userEvent.setup();

      const revert = await screen.findByRole("button", { name: "Revert Hello Frame to the bundled version on this machine" });
      // One control, not two: the revert *is* the delete.
      expect(screen.queryByRole("button", { name: "Delete Hello Frame's package from this machine" })).toBeNull();

      await user.click(revert);
      const dialog = await screen.findByRole("dialog", { name: "Revert to bundled" });
      expect(within(dialog).getByText(/the bundled version loads again/)).toBeDefined();
      await user.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(uninstall).toHaveBeenCalledWith("m-1", { pluginId: "hello-frame" });
    });

    /**
     * A *Not loaded* row has no id -- that is why it is a directory in the first place. The directory
     * is root-relative, which is both all the daemon sends and all it accepts.
     */
    it("deletes a Not loaded directory by directory, and shows the daemon's refusal when it says to use the id", async () => {
      const broken: MachinePluginBrokenMsg[] = [{ directory: "hello-frame/1.0.0", reason: "manifest.json: invalid JSON at line 3" }];
      const uninstall = vi.fn(async () => { throw new Error("hello-frame/1.0.0 is a recorded install; uninstall it by id instead"); });
      mount(seed({ plugins: [PLUGIN], broken }), controller({ uninstallMachinePlugin: uninstall }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Delete the package directory hello-frame/1.0.0 from this machine" }));
      const dialog = await screen.findByRole("dialog", { name: "Delete from this machine" });
      expect(within(dialog).getByText("hello-frame/1.0.0 will be removed from Studio.")).toBeDefined();
      await user.click(within(dialog).getByRole("button", { name: "Delete" }));

      expect(uninstall).toHaveBeenCalledWith("m-1", { directory: "hello-frame/1.0.0" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      // Surfaced rather than swallowed: "delete it by id instead" is advice the reader can act on.
      expect((await screen.findByRole("alert")).textContent).toContain("uninstall it by id instead");
    });

    /** An install the daemon says is still running: a spinner, and every action on that card refused. */
    it("spins and disables the actions for a plugin the daemon is still installing", async () => {
      mount(seed({ plugins: [enabled(true), SIDELOADED], installing: ["hello-frame"] }));

      expect(await screen.findByRole("status", { name: "Adding Hello Frame to Studio…" })).toBeDefined();
      expect(screen.queryByRole("status", { name: "Adding Asset Studio to Studio…" })).toBeNull();
      expect((screen.getByRole("button", { name: "Uninstall Hello Frame" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Delete Hello Frame's package from this machine" }) as HTMLButtonElement).disabled).toBe(true);
      // Its neighbour is untouched: the spinner is about one package, not about the page.
      expect((screen.getByRole("button", { name: "Uninstall Asset Studio" }) as HTMLButtonElement).disabled).toBe(false);
    });

    /**
     * **The regression this whole naming split exists to prevent.** Upstream spent the words Install
     * and Uninstall on the *app-wide* record and Enable/Disable on the machine's enable bit; the
     * package controls are new neighbours and must change neither. So this checks code this task did
     * not touch: Install still writes the machine bit and records app-wide, Uninstall still touches no
     * machine -- and neither ever reaches the install or uninstall commands.
     */
    it("leaves upstream's Install and Uninstall sending exactly what they sent before", async () => {
      const store = seed({ plugins: [PLUGIN], session: true });
      const setEnabled = vi.fn(async (_machineId: string, _pluginId: string, value: boolean) => {
        const plugins = [enabled(value)];
        store.getState().setMachinePlugins("m-1", plugins);
        return { plugins, broken: [], unreadable: [], installing: [] };
      });
      const active = mount(store, controller({ setMachinePluginEnabled: setEnabled }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Install Asset Studio" }));
      expect(setEnabled).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true, undefined);
      await waitFor(() => expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]));

      await user.click(screen.getByRole("button", { name: "Uninstall Asset Studio" }));
      await waitFor(() => expect(store.getState().installedPlugins).toEqual([]));
      expect(setEnabled).toHaveBeenCalledTimes(1);

      // Neither the app layer nor the enable bit is a package command, and nothing above sent one.
      expect(active.installMachinePlugin).not.toHaveBeenCalled();
      expect(active.uninstallMachinePlugin).not.toHaveBeenCalled();
    });
  });

  /**
   * The registry: the catalog list, *Get*, *Update*, and the once-a-day check around all three.
   *
   * The page is handed a real {@link createRegistryClient} over a stubbed `fetch` rather than a
   * hand-written client object, so every one of these cases runs the zod parse, the deadline and
   * the URL joining that stand between a remote service and this page. A fake client would test
   * this file's idea of a registry.
   */
  describe("the registry catalog", () => {
    const REGISTRY = "https://registry.test";

    const CATALOG_ENTRY = {
      id: "acme.sprite-tools",
      publisher: "acme",
      displayName: "Sprite Tools",
      description: "Slice and pack sprite sheets.",
      latest: { version: "1.2.0", engines: { cadre: ">=0.2.0" }, publishedAt: "2026-09-08T00:00:00Z" },
    };

    const VERSION_DOC = {
      id: "acme.sprite-tools",
      version: "1.2.0",
      manifest: {
        id: "acme.sprite-tools",
        name: "Sprite Tools",
        version: "1.2.0",
        engines: { cadre: ">=0.2.0" },
        permissions: ["network", "data:git"],
        contributions: [],
      },
      assets: [{
        platform: "any",
        sha256: "a".repeat(64),
        sizeBytes: 4096,
        url: "/registry/v1/plugins/acme.sprite-tools/versions/1.2.0/download",
      }],
      yanked: false,
      publishedAt: "2026-09-08T00:00:00Z",
    };

    /** One page and one version document, and a count of what was actually asked for. */
    function registryFetch(options: { entries?: unknown[]; refuse?: number } = {}) {
      return vi.fn(async (input: unknown) => {
        const url = String(input);
        if (options.refuse !== undefined) {
          return new Response(JSON.stringify({ error: "no" }), {
            status: options.refuse,
            headers: { "content-type": "application/json" },
          });
        }
        const body = url.includes("/versions/")
          ? VERSION_DOC
          : { entries: options.entries ?? [CATALOG_ENTRY] };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      });
    }

    function clientOver(fetchImpl: ReturnType<typeof registryFetch>) {
      return createRegistryClient(REGISTRY, { fetch: fetchImpl as unknown as typeof fetch });
    }

    function mountWithRegistry(store: ReturnType<typeof seed>, client: RegistryClient, active = controller()) {
      store.getState().setRegistryUrl(REGISTRY);
      const view = render(
        <AppProvider value={{ store, controller: active }}>
          <PluginStorePage registryClientForTests={client} />
        </AppProvider>,
      );
      return { active, view };
    }

    it("counts registry-only installed entries in the Installed filter", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      store.setState({ installedPlugins: ["acme.sprite-tools"] });
      mountWithRegistry(store, clientOver(registryFetch()));
      await screen.findByText("Sprite Tools");
      await userEvent.setup().click(screen.getByRole("button", { name: "Installed · 1" }));
      const list = screen.getByRole("list", { name: "Plugin Store" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(1);
      expect(within(list).getByText("Sprite Tools")).toBeDefined();
    });

    it("lists the registry's packages under the machine's own list", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      mountWithRegistry(store, clientOver(registryFetch()));
      expect(await screen.findByText("Sprite Tools")).toBeDefined();
      expect(screen.getByText("by acme")).toBeDefined();
      // And the machine's own catalog is still there above it.
      expect(screen.getByRole("button", { name: "View details for Asset Studio" })).toBeDefined();
    });

    it("shows each plugin once and filters the unified list by Official", async () => {
      const bundled: MachinePluginStateMsg = { ...enabled(true), installed: { ...INSTALLED_AT, source: "bundled" } };
      const official = { ...CATALOG_ENTRY, id: "cadre.asset-studio", publisher: "cadre", displayName: "Asset Studio", latest: { ...CATALOG_ENTRY.latest, version: "9.0.0" } };
      const store = seed({ plugins: [bundled], broken: [], unreadable: [], installing: [] });
      mountWithRegistry(store, clientOver(registryFetch({ entries: [CATALOG_ENTRY, official, official] })));
      await screen.findByText("Sprite Tools");
      const list = screen.getByRole("list", { name: "Plugin Store" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(2);
      expect(screen.queryByRole("heading", { name: "Official plugins" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "From the registry" })).toBeNull();
      expect(within(list).getAllByText("Asset Studio", { exact: true })).toHaveLength(1);
      expect(within(list).getByRole("button", { name: "Update Asset Studio to 9.0.0 from the registry" })).toBeDefined();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: /^Official/ }));
      expect(within(list).queryByText("Sprite Tools")).toBeNull();
      expect(within(list).getByText("Asset Studio", { exact: true })).toBeDefined();
      await user.click(screen.getByRole("button", { name: /^Official/ }));
      expect(within(list).getByText("Sprite Tools")).toBeDefined();
      await user.click(screen.getByRole("button", { name: /^Installed/ }));
      expect(within(list).queryByText("Sprite Tools")).toBeNull();
      await user.click(screen.getByRole("button", { name: /^Official/ }));
      await user.click(screen.getByRole("button", { name: "Editor" }));
      expect(screen.getByRole("button", { name: /^Installed/ }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: /^Official/ }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "Editor" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(list).getAllByRole("listitem")).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: /^Installed/ }));
      expect(screen.getByRole("button", { name: "Editor" }).getAttribute("aria-pressed")).toBe("true");
      await user.click(screen.getByRole("button", { name: /^Official/ }));
      expect(screen.getByRole("button", { name: "Editor" }).getAttribute("aria-pressed")).toBe("true");
      await user.click(screen.getByRole("button", { name: "All" }));
      expect(within(list).getByText("Sprite Tools")).toBeDefined();
      await user.click(screen.getByRole("button", { name: /^Installed/ }));
      await user.click(screen.getByRole("button", { name: /^Installed/ }));
      expect(within(list).getByText("Sprite Tools")).toBeDefined();
    });

    /**
     * **The property the whole error design exists for.** A registry that is down, refusing or
     * answering junk costs one quiet line; everything the reader came to this page for keeps
     * working. Each kind is driven through the real client rather than asserted on a hand-made
     * `RegistryError`, so this covers the mapping too.
     */
    it.each([
      ["offline", () => vi.fn(async () => { throw new Error("nothing answered"); })],
      ["refused", () => registryFetch({ refuse: 503 })],
      ["malformed", () => vi.fn(async () => new Response("{\"entries\":\"nope\"}", { status: 200, headers: { "content-type": "application/json" } }))],
    ])("keeps the Installed list working when the registry is %s", async (_kind, makeFetch) => {
      const store = seed({ plugins: [enabled(true)], session: true });
      mountWithRegistry(store, clientOver(makeFetch() as ReturnType<typeof registryFetch>));

      expect(await screen.findByTestId("plugin-catalog-unreachable")).toBeDefined();
      // Not a page-level error, and not a blank page: the card and its actions.
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "View details for Asset Studio" })).toBeDefined();
      expect(screen.getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
    });

    /**
     * *Get*: the version document, then the confirmation that can finally name a plugin, then the
     * `registry` source on the wire — **and the app-wide record**, without which the package lands
     * on the machine and is offered by no surface in the product.
     */
    it("gets a catalog package, confirming it by name, and records the app layer", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const fetchImpl = registryFetch();
      const install = vi.fn(async () => ({
        plugins: [PLUGIN],
        broken: [],
        unreadable: [],
        installing: [],
        installed: { pluginId: "acme.sprite-tools", version: "1.2.0" },
      }));
      const { active } = mountWithRegistry(store, clientOver(fetchImpl), controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Get Sprite Tools 1.2.0 from the registry" }));

      const dialog = await screen.findByRole("dialog");
      const details = within(dialog).getByTestId("plugin-install-details");
      expect(details.textContent).toContain("Sprite Tools");
      expect(details.textContent).toContain("acme");
      expect(details.textContent).toContain("1.2.0");
      expect(details.textContent).toContain("a".repeat(64));
      // What the version document's manifest declares, before anything is fetched (#1103).
      const permissions = within(details).getByTestId("plugin-install-permissions");
      expect(within(permissions).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Network", "Git data"]);
      // The registry itself is still named: a display name a stranger's registry chose proves nothing.
      expect(within(dialog).getByText(REGISTRY, { exact: true })).toBeDefined();

      await user.click(within(dialog).getByRole("button", { name: /^Add$/ }));

      expect(active.installMachinePlugin).toHaveBeenCalledWith("m-1", {
        kind: "registry",
        registry: REGISTRY,
        pluginId: "acme.sprite-tools",
        version: "1.2.0",
      });
      await waitFor(() => expect(store.getState().installedPlugins).toContain("acme.sprite-tools"));
    });

    /**
     * The Registry URL is a setting, and a version read is not instant. A read that was in flight
     * when the setting changed must not open a confirmation naming a base the user has moved away
     * from — pressing Add there would install from the old registry. Raised by an independent
     * review, which found `generation` covering unmount and machine changes but not this one.
     */
    it("drops a version read whose registry was replaced while it was in flight", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      let release: (() => void) | undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const fetchImpl = vi.fn(async (input: unknown) => {
        if (String(input).includes("/versions/")) {
          await held;
          return new Response(JSON.stringify(VERSION_DOC), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ entries: [CATALOG_ENTRY] }), { status: 200, headers: { "content-type": "application/json" } });
      });
      const { active } = mountWithRegistry(store, clientOver(fetchImpl as ReturnType<typeof registryFetch>));

      await userEvent.setup().click(await screen.findByRole("button", { name: /^Get Sprite Tools/ }));
      act(() => { store.getState().setRegistryUrl("https://elsewhere.test"); });
      release!();

      // No dialog at all, so nothing can be confirmed against the registry that has been left.
      await waitFor(() => expect(fetchImpl.mock.calls.some((call) => String(call[0]).includes("/versions/"))).toBe(true));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(active.installMachinePlugin).not.toHaveBeenCalled();
    });

    /** A version document about another package never becomes a confirmation. */
    it("refuses a version document that names a different package", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const fetchImpl = vi.fn(async (input: unknown) => {
        const body = String(input).includes("/versions/")
          ? { ...VERSION_DOC, id: "acme.something-else" }
          : { entries: [CATALOG_ENTRY] };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      });
      const { active } = mountWithRegistry(store, clientOver(fetchImpl as ReturnType<typeof registryFetch>));

      await userEvent.setup().click(await screen.findByRole("button", { name: /^Get Sprite Tools/ }));
      expect(await screen.findByRole("alert")).toBeDefined();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(active.installMachinePlugin).not.toHaveBeenCalled();
    });

    /**
     * Three version documents that pass Zod and must still not become a confirmation. Each names
     * the right id and version at the envelope, so the pre-existing mismatch check lets all three
     * through; each was found by an independent review pass.
     *
     * - **yanked**: a withdrawn release stays *downloadable* by exact version, which is what keeps
     *   an existing install working (§4.3) — but offering a new one is the one thing yanking is
     *   for, and the catalog list is up to a day old so it cannot know.
     * - **a manifest that disagrees**: the manifest is what the daemon reads and what the package
     *   becomes, so an envelope that agrees while the manifest does not is the same substitution.
     * - **no assets**: nothing to download is nothing to confirm; the daemon refused it on the far
     *   side of the dialog.
     */
    it.each([
      ["a withdrawn release", { ...VERSION_DOC, yanked: true }],
      ["a manifest naming another package", {
        ...VERSION_DOC,
        manifest: { ...VERSION_DOC.manifest, id: "acme.something-else" },
      }],
      ["a manifest naming another version", {
        ...VERSION_DOC,
        manifest: { ...VERSION_DOC.manifest, version: "9.9.9" },
      }],
      ["a release with no archive", { ...VERSION_DOC, assets: [] }],
    ])("refuses %s before it can be confirmed", async (_name, document) => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const fetchImpl = vi.fn(async (input: unknown) => {
        const body = String(input).includes("/versions/") ? document : { entries: [CATALOG_ENTRY] };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      });
      const { active } = mountWithRegistry(store, clientOver(fetchImpl as ReturnType<typeof registryFetch>));

      await userEvent.setup().click(await screen.findByRole("button", { name: /^Get Sprite Tools/ }));

      expect(await screen.findByRole("alert")).toBeDefined();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(active.installMachinePlugin).not.toHaveBeenCalled();
    });

    /**
     * *Update* on an installed row, when the catalog has something newer this daemon can run. Same
     * source, same confirmation: replacing running software is not a quieter operation than adding
     * it.
     */
    it("offers Update on an outdated registry package and counts it for the nav badge", async () => {
      const outdated: MachinePluginStateMsg = {
        ...PLUGIN,
        manifest: { ...PLUGIN.manifest, id: "acme.sprite-tools", name: "Sprite Tools", version: "1.0.0" },
        enabled: true,
        installed: { version: "1.0.0", source: "registry", installedAt: "2026-09-01T00:00:00Z", platform: "any" },
      };
      const store = seed({ plugins: [outdated], broken: [], unreadable: [], installing: [] });
      const install = vi.fn(async () => ({
        plugins: [outdated],
        broken: [],
        unreadable: [],
        installing: [],
        installed: { pluginId: "acme.sprite-tools", version: "1.2.0" },
      }));
      const { active } = mountWithRegistry(store, clientOver(registryFetch()), controller({ installMachinePlugin: install }));
      const user = userEvent.setup();

      const update = await screen.findByRole("button", { name: "Update Sprite Tools to 1.2.0 from the registry" });
      // The badge the workspace nav draws, written by this page because it is the only surface that
      // knows which machine's roster the catalog was compared against.
      await waitFor(() => expect(store.getState().pluginUpdateCount).toBe(1));

      await user.click(update);
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^Add$/ }));
      expect(active.installMachinePlugin).toHaveBeenCalledWith("m-1", {
        kind: "registry",
        registry: REGISTRY,
        pluginId: "acme.sprite-tools",
        version: "1.2.0",
      });
    });

    /**
     * At most once a day, and **across mounts** — which is why the timestamp is in the config
     * document and the snapshot in the store rather than in a ref this component owns. A page that
     * re-asked on every open would be a request per navigation for as long as the app was running.
     */
    it("does not read the catalog again when the Store is reopened inside the day", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const fetchImpl = registryFetch();
      const client = clientOver(fetchImpl);
      const { view } = mountWithRegistry(store, client);
      expect(await screen.findByText("Sprite Tools")).toBeDefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(store.getState().pluginCatalogCheckedAt).toBeDefined();

      view.unmount();
      render(
        <AppProvider value={{ store, controller: controller() }}>
          <PluginStorePage registryClientForTests={client} />
        </AppProvider>,
      );
      expect(await screen.findByText("Sprite Tools")).toBeDefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    /** A day later it asks again, from the timestamp alone -- no timer survived the close. */
    it("reads the catalog again once the day is up", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const fetchImpl = registryFetch();
      const client = clientOver(fetchImpl);
      const { view } = mountWithRegistry(store, client);
      expect(await screen.findByText("Sprite Tools")).toBeDefined();
      view.unmount();

      // Two days ago, written the way `setPluginCatalog` writes it.
      act(() => {
        store.getState().setPluginCatalog(
          { registryUrl: REGISTRY, ok: true, entries: [CATALOG_ENTRY] },
          new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        );
      });
      render(
        <AppProvider value={{ store, controller: controller() }}>
          <PluginStorePage registryClientForTests={client} />
        </AppProvider>,
      );
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    });

    /**
     * A snapshot for a registry that is no longer the configured one is dropped, not stored.
     *
     * A catalog read has a ten-second deadline and the Registry URL is a setting, so registry A's
     * answer can land after the person has moved to B. Storing it replaced B's (cleared) catalog
     * with A's rows *and* stamped `pluginCatalogCheckedAt`, so B was then not read for a day and
     * the nav badge counted versions B does not publish. Raised by an independent review pass.
     */
    it("drops a catalog snapshot for a registry that is no longer configured", () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      act(() => void store.getState().setRegistryUrl("https://elsewhere.example"));

      act(() => {
        store.getState().setPluginCatalog({ registryUrl: REGISTRY, ok: true, entries: [CATALOG_ENTRY] });
      });

      expect(store.getState().pluginCatalog).toBeUndefined();
      // And nothing was stamped, so the configured registry is still due a read.
      expect(store.getState().pluginCatalogCheckedAt).toBeUndefined();
    });

    /** A refusal is not retried on remount either: reopening a page is not evidence of recovery. */
    it("does not re-ask a registry that refused, within the run", async () => {
      const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
      const fetchImpl = registryFetch({ refuse: 503 });
      const client = clientOver(fetchImpl);
      const { view } = mountWithRegistry(store, client);
      expect(await screen.findByTestId("plugin-catalog-unreachable")).toBeDefined();
      view.unmount();

      render(
        <AppProvider value={{ store, controller: controller() }}>
          <PluginStorePage registryClientForTests={client} />
        </AppProvider>,
      );
      expect(await screen.findByTestId("plugin-catalog-unreachable")).toBeDefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // And nothing was stamped, so a relaunch is the retry.
      expect(store.getState().pluginCatalogCheckedAt).toBeUndefined();
    });
  });
});


it.each(["path", "url", "registry"] as const)("keeps Disable and Uninstall for an enabled %s editor plugin", async (source) => {
  const plugin = { ...PLUGIN, installed: { ...INSTALLED_AT, source } };
  const store = seed({ plugins: [{ ...plugin, enabled: true }], session: true });
  const write = vi.fn(async (_machine: string, _id: string, enabled: boolean) => {
    const plugins = [{ ...plugin, enabled }];
    store.getState().setMachinePlugins("m-1", plugins);
    return { plugins, broken: [], unreadable: [], installing: [] };
  });
  mount(store, controller({ setMachinePluginEnabled: write }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Disable Asset Studio" }));
  expect(write).toHaveBeenLastCalledWith("m-1", "cadre.asset-studio", false, undefined);
  expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Asset Studio disabled");
  await user.click(screen.getByRole("button", { name: /Installed.*1/ }));
  expect(screen.getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Enable Asset Studio" }));
  expect(write).toHaveBeenLastCalledWith("m-1", "cadre.asset-studio", true, undefined);
  await user.click(screen.getByRole("button", { name: "Disable Asset Studio" }));
  await user.click(screen.getByRole("button", { name: "Uninstall Asset Studio" }));
  expect(store.getState().installedPlugins).not.toContain("cadre.asset-studio");
  expect(write).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("button", { name: "Enable Asset Studio" })).toBeNull();
});


it("offers only Disable and Enable for a bundled editor, preserving its installation", async () => {
  const plugin = { ...PLUGIN, enabled: true, installed: { ...INSTALLED_AT, source: "bundled" as const } };
  const store = seed({ plugins: [plugin], session: true });
  const write = vi.fn(async (_machine: string, _id: string, enabled: boolean) => {
    const plugins = [{ ...plugin, enabled }];
    store.getState().setMachinePlugins("m-1", plugins);
    return { plugins, broken: [], unreadable: [], installing: [] };
  });
  const active = mount(store, controller({ setMachinePluginEnabled: write }));
  const user = userEvent.setup();
  expect(await screen.findByRole("button", { name: "Open Asset Studio" })).toBeDefined();
  expect(screen.queryByRole("button", { name: "Uninstall Asset Studio" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Disable Asset Studio" }));
  expect(write).toHaveBeenLastCalledWith("m-1", "cadre.asset-studio", false, undefined);
  expect(store.getState().installedPlugins).toContain("cadre.asset-studio");
  expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Uninstall Asset Studio" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Enable Asset Studio" }));
  expect(write).toHaveBeenLastCalledWith("m-1", "cadre.asset-studio", true, undefined);
  expect(screen.getByRole("button", { name: "Disable Asset Studio" })).toBeDefined();
  expect(active.uninstallMachinePlugin).not.toHaveBeenCalled();
});

it("enables a bundled plugin that is not yet installed app-wide", async () => {
  const plugin = { ...PLUGIN, installed: { ...INSTALLED_AT, source: "bundled" as const } };
  const store = seed({ plugins: [plugin] });
  const active = mount(store);
  expect(screen.queryByRole("button", { name: "Install Asset Studio" })).toBeNull();
  await userEvent.setup().click(await screen.findByRole("button", { name: "Enable Asset Studio" }));
  expect(active.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true, undefined);
  expect(store.getState().installedPlugins).toContain("cadre.asset-studio");
});

it("offers Enable and Disable for bundled app plugins without a daemon", async () => {
  const store = createSessionStore();
  store.setState({ installedPlugins: [] });
  const active = mount(store);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Enable Desktop Pet" }));
  expect(screen.queryByRole("button", { name: "Uninstall Desktop Pet" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Disable Desktop Pet" }));
  expect(store.getState().installedPlugins).toContain("cadre.desktop-pet");
  expect(store.getState().disabledAppPlugins).toContain("cadre.desktop-pet");
  expect(screen.getByRole("button", { name: "Enable Desktop Pet" })).toBeDefined();
  expect(active.setMachinePluginEnabled).not.toHaveBeenCalled();
});

it("shows a pending Enable for a bundled plugin and prevents duplicate writes", async () => {
  const plugin = { ...PLUGIN, installed: { ...INSTALLED_AT, source: "bundled" as const } };
  const store = seed({ plugins: [plugin] });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const write = vi.fn(async () => { await pending; return { plugins: [plugin], broken: [], unreadable: [], installing: [] }; });
  mount(store, controller({ setMachinePluginEnabled: write }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Enable Asset Studio" }));
  const enabling = screen.getByRole("button", { name: "Enable Asset Studio" }) as HTMLButtonElement;
  expect(enabling.textContent).toBe("Enabling\u2026");
  expect(enabling.disabled).toBe(true);
  expect(enabling.getAttribute("aria-busy")).toBe("true");
  await user.click(enabling);
  expect(write).toHaveBeenCalledTimes(1);
  await act(async () => finish());
});

/** An unknown route falls back to a known machine; one machine needs no picker. */
it("falls back to a machine it knows when the route names one it does not", async () => {
  const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
  const activeController = controller();
  render(<AppProvider value={{ store, controller: activeController }}><PluginStorePage preferredMachineId="remote" /></AppProvider>);
  expect(await screen.findByRole("button", { name: "Install Asset Studio" })).toBeDefined();
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
  expect(screen.queryByRole("combobox", { name: "machine whose plugins to show" })).toBeNull();
});

/** Two machines the active context lists, so the page has a choice to make and a control to make it. */
function seedTwoMachines() {
  const store = seed({ plugins: [PLUGIN], broken: [], unreadable: [], installing: [] });
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
    { machineId: "m-2", name: "Render Box", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
  ]);
  return store;
}

/** A machine's settings page opens the Store *for that machine* -- the prop was being dropped. */
it("is about the machine the route named", async () => {
  const store = seedTwoMachines();
  const activeController = controller();
  render(<AppProvider value={{ store, controller: activeController }}><PluginStorePage preferredMachineId="m-2" /></AppProvider>);
  expect(await screen.findByRole("button", { name: "Install Asset Studio" })).toBeDefined();
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-2");
  expect(activeController.readMachinePlugins).not.toHaveBeenCalledWith("m-1");
  expect(screen.getByRole("combobox", { name: "machine whose plugins to show" }).textContent).toContain("Render Box");
});

it("reads and writes the machine the reader picks", async () => {
  const store = seedTwoMachines();
  const activeController = mount(store);
  const picker = await screen.findByRole("combobox", { name: "machine whose plugins to show" });
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");

  const user = userEvent.setup();
  await pickOption(user, picker, "Render Box");
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-2");

  // The write follows the picked machine too, not the one the page opened on.
  await user.click(screen.getByRole("button", { name: "Install Asset Studio" }));
  expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-2", "cadre.asset-studio", true, undefined);
});

/**
 * The reader's own box, seen from a shared workspace, with the relay reporting it down.
 *
 * The relay is not the path this page takes to that machine -- management goes over the local
 * socket -- so a stale or absent presence record there must not paint an Offline badge over a
 * daemon that is answering, nor disable its controls. Opening is the one thing that genuinely does
 * go over the relay, and it stays refused.
 *
 * Not hypothetical: a machine bound to a relay can sit in its roster as `offline` with no
 * advertised capabilities while its daemon is up and reachable on `daemonUrl`.
 */
it("manages this box from a shared workspace even when the relay says it is down", async () => {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  store.getState().setMachines([
    { machineId: "m-1", name: "Ribtanate", online: false, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
  ], SERVER.serverId);
  // The bridge is talking to that same box right now, whatever the relay believes.
  store.getState().setMachines([
    { machineId: "m-1", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
  ], "local");
  const activeController = controller();
  localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => "m-1", controller: activeController });
  mount(store, activeController);

  const install = await screen.findByRole("button", { name: "Install Asset Studio" });
  expect((install as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByText("Offline")).toBeNull();
  // An enabled control that does nothing is the failure worth pinning: the click has to reach the
  // local connection, not stop at the relay's presence record.
  await userEvent.setup().click(install);
  expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true, undefined);
  // The relay's verdict still governs the one action that travels over it.
  expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
});

/**
 * Main's Open default, kept through the machine picker: with no chat and no route, a workspace
 * whose active projects all live on one machine is about that machine -- not this box, which the
 * local roster would otherwise hand the page first.
 */
it.each([
  { attached: true, name: "Studio", machineId: "m-1", other: "box" },
  { attached: false, name: "This machine", machineId: "box", other: "m-1" },
])("uses $name as the default machine when the folder's workspace attachment is $attached", async ({ attached, name, machineId, other }) => {
  const store = seed({ plugins: [PLUGIN], remote: true });
  store.getState().setOrgTree({
    workspaces: [{
      workspaceId: "workspace-1", name: "Team", role: "owner", createdAt: "2026-09-03T00:00:00.000Z",
      projects: attached ? [{
        projectId: "org-game", workspaceId: "workspace-1", name: "Game", createdAt: "2026-09-03T00:00:00.000Z",
        checkouts: [{
          checkoutId: "checkout-1", projectId: "org-game", machineId: "m-1", path: "/work/game",
          daemonProjectId: "p-1", createdAt: "2026-09-03T00:00:00.000Z",
        }],
      }] : [],
    }],
  });
  store.getState().applyEvent({ type: "project.list.result", projects: [{
    projectId: "p-1", machineId: "m-1", name: "Game", path: "/work/game", health: "ok",
    vcs: { kind: "none", config: {}, capabilities: { isolation: "none", branches: false, aheadBehind: false,
      merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" },
  }] });
  store.getState().setMachines([
    { machineId: "box", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
  ], "local");
  const activeController = controller();
  mount(store, activeController);

  const picker = await screen.findByRole("combobox", { name: "machine whose plugins to show" });
  expect(picker.textContent).toBe(name);
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith(machineId);
  expect(activeController.readMachinePlugins).not.toHaveBeenCalledWith(other);
});

/**
 * The union of the two rosters, which is what lets one page manage this box *and* open on the
 * workspace's machines. `seedTwoMachines` cannot show it: there both halves are the same map.
 *
 * The duplicate id is the case worth pinning -- the reader's own box, shared into a relay they are
 * also in, so both contexts carry a row for it. The active context's row has to win, because that
 * is the context an open resolves through, and its machines have to come first so the last-resort
 * pick and the picker's order do not depend on which map happened to be spread first.
 */
it("offers both rosters, active machines first, and lets the active row win a shared id", async () => {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  store.getState().setMachines([
    { machineId: "m-2", name: "Render Box", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
    { machineId: "m-1", name: "Studio (via relay)", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
  ], SERVER.serverId);
  // The bridge's own rows: the same box under the local context's label, plus one the relay does
  // not list at all -- which is the half that would vanish without the union.
  store.getState().setMachines([
    { machineId: "m-1", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
    { machineId: "m-3", name: "Old Laptop", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
  ], "local");
  const activeController = controller();
  localBridge.create.mockReturnValue({ load: async () => {}, dispose: vi.fn(), machineId: () => undefined, controller: activeController });
  mount(store, activeController);

  const user = userEvent.setup();
  await user.click(await screen.findByRole("combobox", { name: "machine whose plugins to show" }));
  expect((await screen.findAllByRole("option")).map((option) => option.textContent))
    .toEqual(["Render Box", "Studio (via relay)", "Old Laptop"]);

  // The shared id carries the relay's row, not the local one's stand-in label.
  await user.click(screen.getByRole("option", { name: "Studio (via relay)" }));
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
});


it("offers Disable alongside Open and Uninstall for an editor plugin", async () => {
  const store = seed({ plugins: [{ ...PLUGIN, enabled: true }], session: true });
  mount(store);
  expect(await screen.findByRole("button", { name: "Open Asset Studio" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Disable Asset Studio" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
  act(() => store.getState().setMachinePlugins("m-1", [{ ...PLUGIN, enabled: false }]));
  expect(await screen.findByRole("button", { name: "Enable Asset Studio" })).toBeDefined();
});

/**
 * #1007: this box's package artwork, from a shared workspace whose engine cannot reach this box.
 *
 * The installed asset source is the workspace's engine, and here it refuses every read -- the relay
 * does not list this computer at all. The Store's own loopback connection is the one that owns it,
 * so the package's `icon.svg` has to be read over that, and drawn, rather than the editor fallback.
 *
 * The load is held open on purpose: the icon mounts before the connection has said which box it is,
 * so its first read takes the workspace engine and fails. Installing the route is what has to make
 * it ask again.
 */
it("draws a local package's icon over this box's connection, not the workspace engine", async () => {
  Object.defineProperty(URL, "createObjectURL", { value: () => "blob:local-icon", writable: true, configurable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: () => {}, writable: true, configurable: true });
  const workspaceRead = vi.fn(async (machineId: string) => { throw new Error(`${machineId} is not reachable from this relay`); });
  setPluginAssetSource({ read: workspaceRead });
  const localRead = vi.fn(async () => new TextEncoder().encode("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"));
  try {
    const store = createSessionStore();
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId });
    store.getState().setMachines([
      { machineId: "m-2", name: "Render Box", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [PLUGIN] },
    ], SERVER.serverId);
    const withIcon: MachinePluginStateMsg = { ...SIDELOADED, iconFile: "icon.svg" };
    store.getState().setMachines([
      { machineId: "box", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [withIcon] },
    ], "local");
    let loaded!: () => void;
    let known: string | undefined;
    const activeController = controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [withIcon], broken: [], unreadable: [], installing: [] })) });
    localBridge.create.mockReturnValue({
      load: () => new Promise<void>((resolve) => { loaded = () => { known = "box"; resolve(); }; }),
      dispose: vi.fn(),
      machineId: () => known,
      controller: activeController,
      assets: { read: localRead },
    });
    mount(store, activeController);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "machine whose plugins to show" }));
    await user.click(await screen.findByRole("option", { name: "This machine" }));
    await screen.findByRole("button", { name: "View details for Hello Frame" });
    await waitFor(() => expect(workspaceRead).toHaveBeenCalledWith("box", "hello-frame", "icon.svg"));
    expect(screen.queryByTestId("plugin-icon-image")).toBeNull();

    await act(async () => { loaded(); });
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image").getAttribute("src")).toBe("blob:local-icon"));
    expect(localRead).toHaveBeenCalledWith("box", "hello-frame", "icon.svg");
    // The relay's machine is still the workspace engine's to answer for.
    expect(workspaceRead.mock.calls.every(([machineId]) => machineId === "box")).toBe(true);
  } finally {
    resetPluginAssetsForTest();
  }
});
