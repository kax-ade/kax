import type { MachinePluginBrokenMsg, MachinePluginStateMsg, NodeRuntimeResolutionMsg, PluginInstalledMsg, SessionSummary } from "@cadre/protocol";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import type { Controller, MachinePluginsSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { pickOption } from "../../test-support/select.js";
import { getWorkspaceRoute, openPluginStore, openWorkspacePage, resetWorkspacePage } from "./route.js";
import { PluginStorePage } from "./PluginStorePage.js";
import { WorkspacePageHost } from "./WorkspacePageHost.js";
import { createRegistryClient, type RegistryClient } from "../../plugins/registryClient.js";
import godotPlayManifest from "../../../../../plugins/godot-play/manifest.json" with { type: "json" };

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
    name: "Asset Studio",
    version: "0.2.0",
    engines: { cadre: "*" },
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
    name: "Desktop Pet",
    version: "0.1.0",
    engines: { cadre: "*" },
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
    name: "Gear Zero Theme",
    version: "0.1.0",
    engines: { cadre: "*" },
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
  /** Plugin ids the daemon says it is still installing, as the same result reports them. */
  installing?: readonly string[];
  online?: boolean;
  session?: boolean;
  remote?: boolean;
  remotePermission?: "write" | "read" | "none";
  /** Whether the relay says this viewer may manage the remote machine -- what installs there need. */
  remoteManage?: boolean;
} = {}) {
  // A new store reads the document the last test's store wrote; every case starts unrecorded.
  globalThis.localStorage?.clear();
  const store = createSessionStore();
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
    ...(options.installing === undefined ? {} : { pluginsInstalling: options.installing }),
  }], options.remote ? SERVER.serverId : undefined);
  // What the first roster would have seeded: the app-wide installed set mirrors what is enabled.
  store.getState().seedInstalledPlugins((options.plugins ?? []).filter((plugin) => plugin.enabled).map((plugin) => plugin.manifest.id));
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
    readMachinePlugins: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] })),
    // The real controller writes the answer into the store as it settles; a fake that only resolves
    // leaves the row's `nodeRuntime` absent, which is the "not asked yet" the page must stay quiet on.
    readMachineNode: vi.fn(async () => ({ resolution: SYSTEM_NODE, version: "v1", installing: false })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] })),
    installMachinePlugin: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] })),
    uninstallMachinePlugin: vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] })),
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

beforeEach(() => {
  resetWorkspacePage();
  pluginEditor.open.mockReset();
  pluginEditor.open.mockResolvedValue(undefined);
  pluginEditor.register.mockReset();
  pluginEditor.register.mockResolvedValue({ open: pluginEditor.open });
});

describe("PluginStorePage", () => {
  /**
   * A plugin with a background service needs a Node on the machine that runs it. The card says so
   * only once the daemon has *reported* that it found none -- an unread resolution is silence, not
   * a warning -- and the button it offers is the route to where the fix lives: that machine's own
   * Node.js page, for this box as for any other (design 2026-09-07 §D5).
   */
  it("flags a service plugin when the daemon reports no Node, with a route to its Node.js page, and asks the daemon once", async () => {
    const store = seed({ plugins: [PLUGIN, FUTURE_PLUGIN] });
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
    expect(getWorkspaceRoute()).toMatchObject({ page: "machine", machineId: "m-1", section: "node" });

    // A Node found later takes the flag away.
    act(() => store.getState().setMachineNodeRuntime("m-1", SYSTEM_NODE));
    await waitFor(() => { expect(screen.queryByRole("note", { name: /requires Node\.js/ })).toBeNull(); });
  });

  it("loads the local roster and lists every plugin the daemon reports -- the roster is the catalog", async () => {
    const activeController = mount(seed({ plugins: [PLUGIN, FUTURE_PLUGIN] }));

    expect(await screen.findByText("Asset Studio")).toBeDefined();
    expect(screen.getByText(PLUGIN.manifest.description!)).toBeDefined();
    expect(screen.getByText("2 available")).toBeDefined();
    // The type filter offers only the kinds the catalog has: no Theme pill for a build without one.
    const filter = screen.getByRole("group", { name: "Filter by contribution type" });
    expect(within(filter).getAllByRole("button").map((b) => b.textContent)).toEqual(["All", "Editor", "Widget", "Service"]);
    // A bundled widget plugin is offered too: this page is the only place a plugin can be turned on.
    expect(screen.getByText("Desktop Pet")).toBeDefined();
    // Nothing is on yet, so the installed strip says so rather than standing empty.
    expect(screen.getByText("Nothing installed yet. Pick a plugin below to get started.")).toBeDefined();
    expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
  });

  it("shows installed plugins as a strip of tiles that open the same details drawer", async () => {
    mount(seed({ plugins: [enabled(true), FUTURE_PLUGIN] }));
    const user = userEvent.setup();

    // Installed is the app-wide layer (spec §3): the strip names no machine.
    expect(await screen.findByRole("heading", { name: "Installed plugins" })).toBeDefined();
    expect(screen.getByText("1 plugin")).toBeDefined();
    const tile = screen.getByRole("button", { name: "Asset Studio, installed. View details" });
    expect(screen.queryByRole("button", { name: "Desktop Pet, installed. View details" })).toBeNull();
    // The row keeps its own state mark, so the strip and the row agree.
    const row = screen.getByRole("button", { name: "View details for Asset Studio" }).closest("li")!;
    expect(within(row).getByText("Installed")).toBeDefined();
    expect(within(screen.getByRole("button", { name: "View details for Desktop Pet" }).closest("li")!).queryByText("Installed")).toBeNull();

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

  /**
   * Where a package came from is on its tile and its card, for the two sources a person can act on.
   * A bundled package cannot be uninstalled; a sideloaded one (a URL or a local directory) is theirs
   * to keep in step. A registry install is the ordinary case and says nothing, and so does a roster
   * from a daemon that predates packages and reports no `installed` at all.
   */
  it("badges bundled and sideloaded packages on the tile and the card, and nothing for a registry install", async () => {
    const installed = (source: PluginInstalledMsg["source"]): PluginInstalledMsg =>
      ({ version: "0.2.0", source, installedAt: "2026-09-01T00:00:00Z", platform: "any" });
    const bundled: MachinePluginStateMsg = { ...enabled(true), installed: installed("bundled") };
    const sideloaded: MachinePluginStateMsg = { ...FUTURE_PLUGIN, enabled: true, installed: installed("path") };
    const fromRegistry: MachinePluginStateMsg = { ...THEME_PLUGIN, enabled: true, installed: installed("registry") };
    mount(seed({ plugins: [bundled, sideloaded, fromRegistry] }));

    const tileOf = async (name: string) => screen.findByRole("button", { name: `${name}, installed. View details` });
    const cardOf = (name: string) => screen.getByRole("button", { name: `View details for ${name}` }).closest("li")!;
    expect(within(await tileOf("Asset Studio")).getByText("Bundled")).toBeDefined();
    expect(within(cardOf("Asset Studio")).getByText("Bundled")).toBeDefined();
    expect(within(await tileOf("Desktop Pet")).getByText("Sideloaded")).toBeDefined();
    expect(within(cardOf("Desktop Pet")).getByText("Sideloaded")).toBeDefined();
    expect(within(await tileOf("Gear Zero Theme")).queryByTestId("plugin-source-badge")).toBeNull();
    expect(within(cardOf("Gear Zero Theme")).queryByTestId("plugin-source-badge")).toBeNull();
    // Four badges on the page: two plugins, each on its tile and its card.
    expect(screen.getAllByTestId("plugin-source-badge")).toHaveLength(4);
  });

  it("wears no provenance badge for a roster whose daemon reports no install source", async () => {
    mount(seed({ plugins: [enabled(true), FUTURE_PLUGIN] }));
    await screen.findByRole("button", { name: "Asset Studio, installed. View details" });
    expect(screen.queryByTestId("plugin-source-badge")).toBeNull();
  });

  /**
   * A package directory the daemon found and refused is named, not dropped. Directory and reason are
   * the daemon's own words about the package, shown verbatim. The directory is **root-relative**
   * (`<id>/<version>`) because that is all the daemon sends -- a roster carries no absolute path, so
   * a relay collaborator learns nothing about the owner's disk from one. No action yet; that arrives
   * with the install command.
   */
  it("lists the directories the daemon could not load, with their reasons, under the installed strip", async () => {
    const broken: MachinePluginBrokenMsg[] = [
      { directory: "sprite-tools/0.4.0", reason: "manifest.json: contributions[0].entry must match frame/<name>.html" },
      { directory: "legacy-pixel/1.2.0", reason: "engines.cadre \">=1.0.0\" does not admit this CADRE (0.2.0)" },
    ];
    mount(seed({ plugins: [enabled(true)], broken }));

    const section = await screen.findByRole("region", { name: "Not loaded" });
    expect(within(section).getByText("Package directories on Studio that could not be loaded.")).toBeDefined();
    const rows = within(section).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("sprite-tools/0.4.0").tagName).toBe("CODE");
    expect(within(rows[0]!).getByText("manifest.json: contributions[0].entry must match frame/<name>.html").tagName).toBe("CODE");
    expect(within(rows[1]!).getByText("legacy-pixel/1.2.0")).toBeDefined();
    // The section stands below the installed strip and above the catalogue.
    const installed = screen.getByRole("region", { name: "Installed plugins" });
    const catalog = screen.getByRole("region", { name: "Official plugins" });
    expect(installed.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(catalog) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows no Not loaded section when the daemon reports every directory loaded", async () => {
    mount(seed({ broken: [], plugins: [enabled(true)] }));
    await screen.findByRole("region", { name: "Installed plugins" });
    expect(screen.queryByRole("region", { name: "Not loaded" })).toBeNull();
  });

  it("narrows the catalog by search text and by contribution type, and clears both at once", async () => {
    mount(seed({ plugins: [PLUGIN, FUTURE_PLUGIN] }));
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

  it("installs without optimistic state and blocks duplicate submissions", async () => {
    const store = seed({ plugins: [PLUGIN], session: true });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const write = vi.fn(async (_machineId: string, _pluginId: string, value: boolean) => {
      await pending;
      const plugins = [enabled(value)];
      store.getState().setMachinePlugins("m-1", plugins);
      return { plugins, broken: [], installing: [] };
    });
    mount(store, controller({ setMachinePluginEnabled: write }));
    const user = userEvent.setup();
    const install = await screen.findByRole("button", { name: "Install Asset Studio" }) as HTMLButtonElement;

    await user.click(install);
    expect(write).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true);
    expect(install.disabled).toBe(true);
    expect(install.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Installing Asset Studio…");
    expect(screen.queryByText("Installed")).toBeNull();
    await user.click(install);
    expect(write).toHaveBeenCalledTimes(1);

    act(() => finish());
    expect(await screen.findByText("Installed")).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Asset Studio installed");
    expect(screen.getByRole("button", { name: "Open Asset Studio" })).toBeDefined();
  });

  it("rechecks the active context before a stale install control can send", async () => {
    const store = seed({ plugins: [PLUGIN] });
    const write = vi.fn(async () => ({ plugins: [enabled(true)], broken: [], installing: [] }));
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

  /** Uninstalling is the app layer alone: recorded at once, no daemon write, the machine's bit left as it was. */
  it("uninstalls app-wide at once, touching no machine", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    const write = vi.fn(async () => ({ plugins: [enabled(true)], broken: [], installing: [] }));
    mount(store, controller({ setMachinePluginEnabled: write }));
    const uninstall = await screen.findByRole("button", { name: "Uninstall Asset Studio" });

    await userEvent.setup().click(uninstall);
    expect(write).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("Installed")).toBeNull());
    expect(store.getState().installedPlugins).toEqual([]);
    expect(screen.getByRole("button", { name: "Install Asset Studio" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
    // The machine still has it on; reinstalling needs no daemon round trip.
    expect(store.getState().machines.get("m-1")?.plugins?.[0]?.enabled).toBe(true);
  });

  /** The per-machine layer: the switch writes to the daemon and reflects only what the daemon answered. */
  it("turns a plugin off on the machine only after the daemon's roster changes", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const write = vi.fn(async () => {
      await pending;
      const plugins = [enabled(false)];
      store.getState().setMachinePlugins("m-1", plugins);
      return { plugins, broken: [], installing: [] };
    });
    mount(store, controller({ setMachinePluginEnabled: write }));
    const off = await screen.findByRole("button", { name: "Turn Asset Studio off for Studio" });
    expect(off.getAttribute("aria-pressed")).toBe("true");

    await userEvent.setup().click(off);
    expect(write).toHaveBeenCalledWith("m-1", "cadre.asset-studio", false);
    expect(screen.getByText("Installed")).toBeDefined();
    expect(screen.getByRole("button", { name: "Turn Asset Studio off for Studio" }).getAttribute("aria-pressed")).toBe("true");
    act(() => finish());

    const on = await screen.findByRole("button", { name: "Turn Asset Studio on for Studio" });
    expect(on.getAttribute("aria-pressed")).toBe("false");
    // Still installed app-wide; only this machine says no, so nothing opens here.
    expect(screen.getByText("Installed")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
  });

  it("keeps the daemon's state and restores the action after a refused install", async () => {
    mount(
      seed({ plugins: [PLUGIN] }),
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
        return { plugins: [PLUGIN], broken: [], installing: [] } satisfies MachinePluginsSnapshot;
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
    const store = seed({ remote: true });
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
    expect(screen.getByText("Installed")).toBeDefined();
    expect(screen.getAllByText("Offline").length).toBeGreaterThan(0);
    // The app layer needs no machine; the machine's own switch does.
    expect((screen.getByRole("button", { name: "Uninstall Asset Studio" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Turn Asset Studio off for Studio" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
    expect(activeController.readMachinePlugins).not.toHaveBeenCalled();
  });

  it("opens details with permissions and contributions, then restores focus on Escape", async () => {
    mount(seed({ plugins: [PLUGIN] }));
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
    mount(seed({ plugins: [COLLIDING] }), controller({
      readMachinePlugins: vi.fn(async () => ({ plugins: [COLLIDING], broken: [], installing: [] })),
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
    mount(seed({ plugins: [CONFIGURABLE] }), controller({
      readMachinePlugins: vi.fn(async () => ({ plugins: [CONFIGURABLE], broken: [], installing: [] })),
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
    mount(seed({ plugins: [CONFIGURABLE] }), controller({
      readMachinePlugins: vi.fn(async () => ({ plugins: [CONFIGURABLE], broken: [], installing: [] })),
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
    const store = seed({ plugins: [{ ...THEME_PLUGIN, enabled: true }] });
    mount(store, controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [{ ...THEME_PLUGIN, enabled: true }], broken: [], installing: [] })) }));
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
    mount(seed({ plugins: [colliding] }), controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [colliding], broken: [], installing: [] })) }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Apply the Gear Zero theme" })).toBeNull();
  });

  it("offers no Apply for a theme whose plugin is not installed", async () => {
    mount(seed({ plugins: [THEME_PLUGIN] }), controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [THEME_PLUGIN], broken: [], installing: [] })) }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Apply the Gear Zero theme" })).toBeNull();
  });

  it("closes only the details drawer on Escape when hosted as a workspace page", async () => {
    const store = seed({ plugins: [PLUGIN] });
    openPluginStore();
    render(
      <AppProvider value={{ store, controller: controller() }}>
        <WorkspacePageHost />
      </AppProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Asset Studio" }));
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(getWorkspaceRoute()?.page).toBe("plugins");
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
    expect(getWorkspaceRoute()).toBeUndefined();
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
      openWorkspacePage("members");
      finish({ open: pluginEditor.open });
    });
    await act(async () => { await Promise.resolve(); });

    expect(pluginEditor.open).not.toHaveBeenCalled();
    expect(getWorkspaceRoute()?.page).toBe("members");
  });

  it("serializes editor opening against uninstall for the same plugin", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    let finish!: (api: { open: typeof pluginEditor.open }) => void;
    pluginEditor.register.mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    const write = vi.fn(async () => ({ plugins: [enabled(false)], broken: [], installing: [] }));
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
    act(() => openWorkspacePage("members"));
    act(() => finish());
    await act(async () => { await Promise.resolve(); });

    expect(getWorkspaceRoute()?.page).toBe("members");
  });

  it("does not offer Open without a matching current session", async () => {
    mount(seed({ plugins: [enabled(true)] }));
    await screen.findByRole("button", { name: "View details for Asset Studio" });

    expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "View details for Asset Studio" }));
    expect(screen.getByText("Open a chat on Studio to use this plugin.")).toBeDefined();
  });

  /**
   * The store used to show a "switch to Local" card in any other context. A remote machine is a
   * machine: its daemon answers the roster and its plugin writes under this viewer's share role, so
   * the page reads it, offers Install to a viewer the relay says may write, and sends the write
   * addressed to that machine.
   */
  it("reads a remote machine's catalog in a relay context and installs on it for a viewer who may manage it", async () => {
    openPluginStore();
    const store = seed({ plugins: [PLUGIN], remote: true });
    const write = vi.fn(async () => ({ plugins: [enabled(true)], broken: [], installing: [] }));
    const activeController = mount(store, controller({ setMachinePluginEnabled: write }));

    expect(await screen.findByRole("button", { name: "View details for Asset Studio" })).toBeDefined();
    expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
    expect(activeController.readMachineNode).toHaveBeenCalledWith("m-1");
    expect(screen.queryByText(/only available locally/)).toBeNull();

    await userEvent.setup().click(screen.getByRole("button", { name: "Install Asset Studio" }));
    expect(write).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true);
  });

  /**
   * `write` is not enough on a remote machine: the daemon lets only the machine's *owner* turn a
   * plugin on (`RelayPluginsHost`), and of the relay's verdicts `manage` is the one that tracks
   * that. A workspace member who may write to the machine's sessions gets a read-only store.
   */
  it("lets a viewer who may write but not manage a remote machine install app-wide, but not switch it on there", async () => {
    openPluginStore();
    const write = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] }));
    mount(seed({ plugins: [PLUGIN], remote: true, remotePermission: "write", remoteManage: false }), controller({ setMachinePluginEnabled: write }));
    const install = await screen.findByRole("button", { name: "Install Asset Studio" });
    expect((install as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText("Unavailable")).toBeDefined();
    await userEvent.setup().click(install);
    // Installed for this app; the machine's bit is the owner's to flip, and nothing was sent.
    expect(write).not.toHaveBeenCalled();
    expect(await screen.findByText("Installed")).toBeDefined();
    expect((screen.getByRole("button", { name: "Turn Asset Studio on for Studio" }) as HTMLButtonElement).disabled).toBe(true);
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
      "This release grants every permission a plugin declares; a service runs with the same access as the daemon.";

    /**
     * A roster the daemon would answer an install with: the plugin that was already there, plus the
     * new one -- and `installed`, which is the daemon naming the package it just put there rather
     * than leaving the page to work it out from the two rosters.
     */
    const afterInstall = {
      plugins: [PLUGIN, SIDELOADED],
      broken: [],
      installing: [],
      installed: { pluginId: "hello-frame", version: "1.0.0" },
    };

    it("offers no Add from file… in a plain browser tab, where there is no dialog to open", async () => {
      mount(seed({ plugins: [PLUGIN] }));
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
      archive.pick.mockResolvedValue("C:\\Users\\dee\\Downloads\\hello-frame-1.0.0.tgz");
      const store = seed({ plugins: [PLUGIN] });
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
      expect(install).toHaveBeenCalledWith("m-1", { kind: "path", path: "C:\\Users\\dee\\Downloads\\hello-frame-1.0.0.tgz" });
      // An open Radix dialog aria-hides the page behind it, so the page's own state is only readable
      // once this has gone.
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(store.getState().installedPlugins).toContain("hello-frame"));
      // And only the new one: a plugin the person had deliberately not installed app-wide stays out.
      expect(store.getState().installedPlugins).toEqual(["hello-frame"]);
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
      archive.pick.mockResolvedValue("C:\\Users\\dee\\Downloads\\asset-studio-0.3.0.tgz");
      // Enabled on the machine, so the first roster seeded it app-wide as an existing user's would.
      const store = seed({ plugins: [{ ...PLUGIN, enabled: true }] });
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
      const active = mount(seed({ plugins: [PLUGIN] }));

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
      const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] }));
      // `enabled: false`, so `seed` records nothing app-wide: this is the app-uninstalled case.
      const store = seed({ plugins: [shadowing] });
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [PLUGIN] });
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
      mount(seed({ plugins: [PLUGIN] }), controller({ installMachinePlugin: install }));

      await userEvent.setup().click(await screen.findByRole("button", { name: "Add a plugin package from a file on this machine" }));

      await waitFor(() => expect(archive.pick).toHaveBeenCalled());
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(install).not.toHaveBeenCalled();
    });

    /** Validated on this side, and refused inline: a URL the schema would reject never reaches the wire. */
    it("refuses a URL it cannot send, beside the box, without asking the daemon", async () => {
      const install = vi.fn(async () => afterInstall);
      mount(seed({ plugins: [PLUGIN] }), controller({ installMachinePlugin: install }));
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
      const store = seed({ plugins: [PLUGIN] });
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
        seed({ plugins: [PLUGIN] }),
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
      const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] }));
      mount(seed({ plugins: [PLUGIN, SIDELOADED] }), controller({ uninstallMachinePlugin: uninstall }));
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
      mount(seed({ plugins: [bundled, { ...FUTURE_PLUGIN, enabled: true }] }));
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
      const uninstall = vi.fn(async () => ({ plugins: [PLUGIN], broken: [], installing: [] }));
      mount(seed({ plugins: [shadowing] }), controller({ uninstallMachinePlugin: uninstall }));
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
     * and Uninstall on the *app-wide* record and the switch beside them on the machine's enable bit;
     * the package controls are new neighbours and must change neither. So this checks code this task
     * did not touch: Install still writes the machine bit and records app-wide, Uninstall still
     * touches no machine, the switch still sends `setEnabled` -- and none of the three ever reaches
     * the install or uninstall commands.
     */
    it("leaves upstream's Install, Uninstall and the per-machine switch sending exactly what they sent before", async () => {
      const store = seed({ plugins: [PLUGIN], session: true });
      const setEnabled = vi.fn(async (_machineId: string, _pluginId: string, value: boolean) => {
        const plugins = [enabled(value)];
        store.getState().setMachinePlugins("m-1", plugins);
        return { plugins, broken: [], installing: [] };
      });
      const active = mount(store, controller({ setMachinePluginEnabled: setEnabled }));
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Install Asset Studio" }));
      expect(setEnabled).toHaveBeenCalledWith("m-1", "cadre.asset-studio", true);
      await waitFor(() => expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]));

      await user.click(screen.getByRole("button", { name: "Turn Asset Studio off for Studio" }));
      expect(setEnabled).toHaveBeenLastCalledWith("m-1", "cadre.asset-studio", false);

      await user.click(screen.getByRole("button", { name: "Uninstall Asset Studio" }));
      await waitFor(() => expect(store.getState().installedPlugins).toEqual([]));
      expect(setEnabled).toHaveBeenCalledTimes(2);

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
        permissions: [],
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

    it("lists the registry's packages under the machine's own list", async () => {
      const store = seed({ plugins: [PLUGIN] });
      mountWithRegistry(store, clientOver(registryFetch()));
      expect(await screen.findByText("Sprite Tools")).toBeDefined();
      expect(screen.getByText("by acme")).toBeDefined();
      // And the machine's own catalog is still there above it.
      expect(screen.getByRole("button", { name: "View details for Asset Studio" })).toBeDefined();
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
      // Not a page-level error, and not a blank page: the installed strip, the card and its actions.
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "Asset Studio, installed. View details" })).toBeDefined();
      expect(screen.getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
    });

    /**
     * *Get*: the version document, then the confirmation that can finally name a plugin, then the
     * `registry` source on the wire — **and the app-wide record**, without which the package lands
     * on the machine and is offered by no surface in the product.
     */
    it("gets a catalog package, confirming it by name, and records the app layer", async () => {
      const store = seed({ plugins: [PLUGIN] });
      const fetchImpl = registryFetch();
      const install = vi.fn(async () => ({
        plugins: [PLUGIN],
        broken: [],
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [outdated] });
      const install = vi.fn(async () => ({
        plugins: [outdated],
        broken: [],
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [PLUGIN] });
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
      const store = seed({ plugins: [PLUGIN] });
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
