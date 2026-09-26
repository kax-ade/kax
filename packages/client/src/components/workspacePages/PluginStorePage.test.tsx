import type { MachinePluginStateMsg, NodeRuntimeResolutionMsg, SessionSummary } from "@cadre/protocol";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import { selectLocalMachineId } from "../../store/context.js";
import type { Controller, MachinePluginsSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { pickOption } from "../../test-support/select.js";
import { getWorkspaceRoute, openPluginStore, openWorkspacePage, resetWorkspacePage } from "./route.js";
import { PluginStorePage } from "./PluginStorePage.js";
import { WorkspacePageHost } from "./WorkspacePageHost.js";
import gearZeroHelpManifest from "../../../../../plugins/gear-zero-help/manifest.json" with { type: "json" };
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

const PLUGIN: MachinePluginStateMsg = {
  manifest: {
    id: "asset-studio",
    name: "Asset Studio",
    version: "0.2.0",
    description: "Generate and manage game assets from within CADRE.",
    permissions: ["network", "storage"],
    contributions: [
      { kind: "editor", id: "asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
      { kind: "service", id: "asset-studio.service", name: "Asset Studio Service", scope: { min: "project", max: "session" } },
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
    id: "desktop-pet",
    name: "Desktop Pet",
    version: "0.1.0",
    description: "A future widget contribution.",
    permissions: [],
    contributions: [{ kind: "widget", id: "desktop-pet.widget", title: "Desktop Pet", entry: "pet.html", scope: { min: "app", max: "app" } }],
  },
  enabled: false,
};

const ZERO_PALETTE = {
  bg: "#f0eee9", surface: "#ffffff", fg: "#1a1a1a", muted: "#6a6a6a", border: "#1a1a1a",
  accent: "#2368c4", accentFg: "#ffffff", ok: "#1e7b48", warn: "#8a6400", err: "#b8323d",
};

const THEME_PLUGIN: MachinePluginStateMsg = {
  manifest: {
    id: "zero-theme",
    name: "Gear Zero Theme",
    version: "0.1.0",
    description: "Paper and ink.",
    permissions: [],
    contributions: [{
      kind: "theme",
      id: "zero-theme.zero",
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
    readMachinePlugins: vi.fn(async () => ({ plugins: [PLUGIN] })),
    // The real controller writes the answer into the store as it settles; a fake that only resolves
    // leaves the row's `nodeRuntime` absent, which is the "not asked yet" the page must stay quiet on.
    readMachineNode: vi.fn(async () => ({ resolution: SYSTEM_NODE, version: "v1", installing: false })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [PLUGIN] })),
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
    expect.objectContaining({ pluginId: "godot-play", contributionId: "godot-play.editor", machineId: "m-1", workspacePath: "/work/game", sessionId: "s-1" }), "m-1", "Godot Play");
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
    expect(within(filter).getAllByRole("button").map((b) => b.textContent)).toEqual(["All", "Editor", "Widget", "Service", "Installed ·0"]);
    // A bundled widget plugin is offered too: this page is the only place a plugin can be turned on.
    expect(screen.getByText("Desktop Pet")).toBeDefined();
    // Nothing is installed yet, so the filter reports zero.
    expect(screen.getByRole("button", { name: "Installed · 0" })).toBeDefined();
    expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
  });

  it("filters installed plugins and opens their details", async () => {
    mount(seed({ plugins: [enabled(true), FUTURE_PLUGIN] }));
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
      return { plugins };
    });
    mount(store, controller({ setMachinePluginEnabled: write }));
    const user = userEvent.setup();
    const install = await screen.findByRole("button", { name: "Install Asset Studio" }) as HTMLButtonElement;

    await user.click(install);
    expect(write).toHaveBeenCalledWith("m-1", "asset-studio", true);
    expect(install.disabled).toBe(true);
    expect(install.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Installing Asset Studio…");
    expect(screen.queryByText("Installed")).toBeNull();
    await user.click(install);
    expect(write).toHaveBeenCalledTimes(1);

    act(() => finish());
    expect(await screen.findByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
    expect(screen.queryByText("Installed")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Asset Studio installed");
    expect(screen.getByRole("button", { name: "Open Asset Studio" })).toBeDefined();
  });

  it("rechecks the active context before a stale install control can send", async () => {
    const store = seed({ plugins: [PLUGIN] });
    const write = vi.fn(async () => ({ plugins: [enabled(true)] }));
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
    expect(store.getState().installedPlugins).not.toContain("asset-studio");
    expect(screen.getByRole("button", { name: "Install Asset Studio" })).toBeDefined();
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
        return { plugins: [PLUGIN] } satisfies MachinePluginsSnapshot;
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
    expect(screen.queryByText("Installed")).toBeNull();
    expect(screen.getAllByText("Offline").length).toBeGreaterThan(0);
    expect((screen.getByRole("button", { name: "Uninstall Asset Studio" }) as HTMLButtonElement).disabled).toBe(false);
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
      readMachinePlugins: vi.fn(async () => ({ plugins: [COLLIDING] })),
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
      expect(writePluginConfig).toHaveBeenCalledWith("m-1", "asset-studio", { mode: "id:none" }, undefined),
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
      readMachinePlugins: vi.fn(async () => ({ plugins: [CONFIGURABLE] })),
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
        "asset-studio",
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
      readMachinePlugins: vi.fn(async () => ({ plugins: [CONFIGURABLE] })),
      readPluginConfig,
      writePluginConfig,
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Asset Studio" }));
    const dialog = screen.getByRole("dialog", { name: "Asset Studio" });

    // Read on open, for this machine and plugin; the stored choice is what the select shows.
    await waitFor(() => expect(readPluginConfig).toHaveBeenCalledWith("m-1", "asset-studio"));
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
      "asset-studio",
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
      "asset-studio",
      { provider: "openai-compatible", model: "gpt-image-1" },
      undefined,
    ));
  });

  it("offers Apply for an enabled theme contribution, which sets the theme and takes its fonts", async () => {
    const store = seed({ plugins: [{ ...THEME_PLUGIN, enabled: true }] });
    mount(store, controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [{ ...THEME_PLUGIN, enabled: true }] })) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();

    const before = store.getState().fonts;
    await user.click(within(dialog).getByRole("button", { name: "Apply the Gear Zero theme" }));
    expect(store.getState().themeId).toBe("zero-theme-zero");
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
    mount(seed({ plugins: [colliding] }), controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [colliding] })) }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "View details for Gear Zero Theme" }));
    const dialog = screen.getByRole("dialog", { name: "Gear Zero Theme" });
    expect(within(dialog).getByText("Theme")).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Apply the Gear Zero theme" })).toBeNull();
  });

  it("offers no Apply for a theme whose plugin is not installed", async () => {
    mount(seed({ plugins: [THEME_PLUGIN] }), controller({ readMachinePlugins: vi.fn(async () => ({ plugins: [THEME_PLUGIN] })) }));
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
      expect.objectContaining({ pluginId: "asset-studio", contributionId: "asset-studio.editor", machineId: "m-1", workspacePath: "/work/game", sessionId: "s-1" }),
      "m-1",
      "Asset Studio",
    );
    expect(getWorkspaceRoute()).toBeUndefined();
  });

  it("offers a machine lobby alongside the project editor without an active session", async () => {
    const plugin: MachinePluginStateMsg = { manifest: gearZeroHelpManifest as MachinePluginStateMsg["manifest"], enabled: true };
    const store = seed({ plugins: [plugin] });
    store.getState().setMachinePlugins("m-1", [plugin], { supportedLevels: ["machine", "project", "session"] });
    openPluginStore("m-1"); mount(store);
    const openButton = await screen.findByRole("button", { name: "Open Gear Zero Assistant" });
    expect(openButton.textContent).toBe("Open");
    await userEvent.setup().click(openButton);
    expect(pluginEditor.open).toHaveBeenCalledWith(expect.objectContaining({ contributionId: "gear-zero-help.editor", machineId: "m-1" }), "m-1", "Gear Zero Assistant");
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

  it("uses the project when the chat ends while the plugin pane is registering", async () => {
    const store = seed({ plugins: [enabled(true)], session: true });
    store.getState().setMachinePlugins("m-1", [enabled(true)], true);
    let finish!: (api: { open: typeof pluginEditor.open }) => void;
    pluginEditor.register.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    openPluginStore("m-1");
    mount(store);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open Asset Studio" }));
    act(() => {
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: SESSION.sessionId, change: "ended",
        summary: { ...SESSION, status: "ended", state: "dead" } });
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
    const write = vi.fn(async () => ({ plugins: [enabled(false)] }));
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
    const store = seed({ plugins: [PLUGIN] });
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
    expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "asset-studio", true);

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
      expect.objectContaining({ pluginId: "asset-studio", machineId: "m-1", sessionId: "s-1", contextId: SERVER.serverId }),
      "m-1", "Asset Studio");
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
    expect(store.getState().active.contextId).toBe(SERVER.serverId);
    await userEvent.setup().click(screen.getByRole("button", { name: "Uninstall Asset Studio" }));
    expect(store.getState().installedPlugins).not.toContain("asset-studio");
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
    store.getState().seedInstalledPlugins(["asset-studio"]);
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
    expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "asset-studio", true);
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
    expect(store.getState().installedPlugins).toContain("desktop-pet");
    expect(store.getState().disabledAppPlugins).toContain("desktop-pet");
    await user.click(screen.getByRole("button", { name: "Enable Desktop Pet" }));
    await user.click(screen.getByRole("button", { name: "Uninstall Desktop Pet" }));
    expect(store.getState().installedPlugins).not.toContain("desktop-pet");
    expect(activeController.setMachinePluginEnabled).not.toHaveBeenCalled();
  });
});


it("disables without uninstalling, enables again, and can uninstall while disabled", async () => {
  const plugin = { ...PLUGIN, manifest: { ...PLUGIN.manifest, contributions: PLUGIN.manifest.contributions.filter((item) => item.kind !== "editor") } };
  const store = seed({ plugins: [{ ...plugin, enabled: true }], session: true });
  const write = vi.fn(async (_machine: string, _id: string, enabled: boolean) => {
    const plugins = [{ ...plugin, enabled }];
    store.getState().setMachinePlugins("m-1", plugins);
    return { plugins };
  });
  mount(store, controller({ setMachinePluginEnabled: write }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Disable Asset Studio" }));
  expect(write).toHaveBeenLastCalledWith("m-1", "asset-studio", false);
  expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Asset Studio disabled");
  await user.click(screen.getByRole("button", { name: /Installed.*1/ }));
  expect(screen.getByRole("button", { name: "Uninstall Asset Studio" })).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Enable Asset Studio" }));
  expect(write).toHaveBeenLastCalledWith("m-1", "asset-studio", true);
  await user.click(screen.getByRole("button", { name: "Disable Asset Studio" }));
  await user.click(screen.getByRole("button", { name: "Uninstall Asset Studio" }));
  expect(store.getState().installedPlugins).not.toContain("asset-studio");
  expect(write).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("button", { name: "Enable Asset Studio" })).toBeNull();
});


/**
 * A route naming a machine the roster does not carry is not an instruction to show nothing: every
 * candidate goes through the same `known()` filter, so an unknown one falls through to the next
 * preference. One machine still needs no picker -- the lead sentence already names it.
 */
it("falls back to a machine it knows when the route names one it does not", async () => {
  const store = seed({ plugins: [PLUGIN] });
  const activeController = controller();
  render(<AppProvider value={{ store, controller: activeController }}><PluginStorePage preferredMachineId="remote" /></AppProvider>);
  expect(await screen.findByRole("button", { name: "Install Asset Studio" })).toBeDefined();
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
  expect(screen.queryByRole("combobox", { name: "machine whose plugins to show" })).toBeNull();
});

/** Two machines the active context lists, so the page has a choice to make and a control to make it. */
function seedTwoMachines() {
  const store = seed({ plugins: [PLUGIN] });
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
  expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-2", "asset-studio", true);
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
  expect(activeController.setMachinePluginEnabled).toHaveBeenCalledWith("m-1", "asset-studio", true);
  // The relay's verdict still governs the one action that travels over it.
  expect(screen.queryByRole("button", { name: "Open Asset Studio" })).toBeNull();
});

/**
 * Main's Open default, kept through the machine picker: with no chat and no route, a workspace
 * whose active projects all live on one machine is about that machine -- not this box, which the
 * local roster would otherwise hand the page first.
 */
it("defaults to the one machine the workspace's projects live on", async () => {
  const store = seed({ plugins: [PLUGIN], remote: true });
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
  expect(picker.textContent).toBe("Studio");
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
  expect(activeController.readMachinePlugins).not.toHaveBeenCalledWith("box");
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
  expect(screen.getAllByRole("option").map((option) => option.textContent))
    .toEqual(["Render Box", "Studio (via relay)", "Old Laptop"]);

  // The shared id carries the relay's row, not the local one's stand-in label.
  await user.click(screen.getByRole("option", { name: "Studio (via relay)" }));
  expect(activeController.readMachinePlugins).toHaveBeenCalledWith("m-1");
});


it("omits Disable for editor plugins and still lets a disabled editor be enabled", async () => {
  const store = seed({ plugins: [{ ...PLUGIN, enabled: true }], session: true });
  mount(store);
  expect(await screen.findByRole("button", { name: "Open Asset Studio" })).toBeDefined();
  expect(screen.queryByRole("button", { name: "Disable Asset Studio" })).toBeNull();
  act(() => store.getState().setMachinePlugins("m-1", [{ ...PLUGIN, enabled: false }]));
  expect(await screen.findByRole("button", { name: "Enable Asset Studio" })).toBeDefined();
});
