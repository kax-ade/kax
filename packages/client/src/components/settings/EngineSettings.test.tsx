import { DEFAULT_REGISTRY_URL } from "@cadre/protocol";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { EngineSettings, REGISTRY_URL_COMMIT_DELAY_MS } from "./EngineSettings.js";
import { LocalDaemonProvider } from "../../daemon/context.js";
import type { LocalDaemon } from "../../platform/localDaemon.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { selectActiveServer, type JoinedServer } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

function activateRelayServer(store: ReturnType<typeof createSessionStore>, server: JoinedServer) {
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
}

const SERVER: JoinedServer = {
  serverId: "http://relay.test#u",
  relayUrl: "http://relay.test",
  userId: "u",
  publicKey: "p",
  secretKey: "s",
  displayName: "U",
};

/**
 * `ConnectionSettings`' suite, carried over when that page became Settings › This machine › Engine
 * (design 2026-09-06). The display-name assertions are gone with the field they covered; everything
 * else it owned still applies to this page, because those parts did not move.
 */
describe("EngineSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  /**
   * #752: the alpha is `distributed` only - nothing archives - so the page about this machine's
   * engine says, in plain words, that losing it loses its sessions, and what the relay still sees.
   */
  it("says that a session lives only on its machine, and that a lost engine is a lost session", () => {
    const store = createSessionStore();
    store.setState({ remoteFeaturesExperiment: true });
    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
    const storage = screen.getByRole("region", { name: "Where your sessions are stored" });
    expect(storage.textContent).toMatch(/kept only on the machine that ran it/);
    expect(storage.textContent).toMatch(/its sessions are lost with it/);
    // And what does reach the relay, because "nothing leaves your machine" would be false (#169 §0).
    expect(storage.textContent).toMatch(/relay still sees that a session exists/);
  });

  /** Remote workspaces off, the desktop default: the same promise, and no relay named in it. */
  it("names no relay while remote workspaces are off", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
    const storage = screen.getByRole("region", { name: "Where your sessions are stored" });
    expect(storage.textContent).toMatch(/its sessions are lost with it/);
    expect(storage.textContent).not.toMatch(/relay/i);
  });

  it("edits the daemon URL through the store", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
    fireEvent.change(screen.getByLabelText("daemon url"), { target: { value: "ws://10.0.0.2:7878" } });
    expect(store.getState().daemonUrl).toBe("ws://10.0.0.2:7878");
  });

  it("keeps setup's daemon address behind a secondary connection control", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings setup /></AppProvider>);
    expect(screen.queryByLabelText("daemon url")).toBeNull();
    const button = screen.getByRole("button", { name: "Connection settings" });
    fireEvent.click(button);
    fireEvent.change(screen.getByLabelText("daemon url"), { target: { value: "ws://localhost:7979" } });
    expect(store.getState().daemonUrl).toBe("ws://localhost:7979");
    fireEvent.click(button);
    expect(screen.queryByLabelText("daemon url")).toBeNull();
  });

  /**
   * The Registry URL (spec 2026-09-08 §3.5): one registry, defaulted to the official one, refused
   * inline when it is not an address the Store could ever reach, and kept in the `~/.cadre/gui`
   * config document through the same `saveSettings` seam every other field on this page uses.
   */
  describe("registry url", () => {
    it("starts at the official registry", () => {
      const store = createSessionStore();
      render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
      expect(screen.getByLabelText<HTMLInputElement>("plugin registry url").value).toBe(DEFAULT_REGISTRY_URL);
      expect(store.getState().registryUrl).toBe(DEFAULT_REGISTRY_URL);
    });

    it("persists an edit into the settings document, trimmed", () => {
      const store = createSessionStore();
      render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
      const field = screen.getByLabelText("plugin registry url");
      fireEvent.change(field, { target: { value: "  http://localhost:8792  " } });
      // Leaving the field commits at once; the keystroke path waits (see the debounce case below).
      fireEvent.blur(field);

      expect(store.getState().registryUrl).toBe("http://localhost:8792");
      // The config document, not a key of this field's own: the same blob `saveSettings` writes.
      expect(JSON.parse(localStorage.getItem("cadre.settings")!).registryUrl).toBe("http://localhost:8792");
      // And nothing invented a second home for it.
      expect(Object.keys(localStorage).filter((key) => /registry/i.test(key))).toEqual([]);
      // A fresh store reads it back rather than falling to the default.
      expect(createSessionStore().getState().registryUrl).toBe("http://localhost:8792");
    });

    it("refuses a non-http(s) address beside the box and stores nothing", () => {
      const store = createSessionStore();
      render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
      fireEvent.change(screen.getByLabelText("plugin registry url"), { target: { value: "file:///etc/passwd" } });

      expect(screen.getByRole("alert").textContent).toContain("https://");
      expect(store.getState().registryUrl).toBe(DEFAULT_REGISTRY_URL);
      expect(localStorage.getItem("cadre.settings")).toBeNull();
    });

    it("does not save an earlier valid prefix when the current address is invalid", () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
        const field = screen.getByLabelText("plugin registry url");
        fireEvent.change(field, { target: { value: "https://reg.example" } });
        fireEvent.change(field, { target: { value: "https://" } });
        act(() => vi.advanceTimersByTime(REGISTRY_URL_COMMIT_DELAY_MS));
        fireEvent.blur(field);
        expect(store.getState().registryUrl).toBe(DEFAULT_REGISTRY_URL);
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * Typing a hostname commits **once**, not once per prefix that happens to parse.
     *
     * `setRegistryUrl` clears the plugin catalog and the update badge, and the Store page — which
     * stays mounted behind this modal — re-reads the catalog when it does. So a commit per
     * keystroke was a network request per keystroke, to every half-typed hostname on the way, plus
     * a config-document write for each. Raised by an independent review pass.
     */
    it("commits a typed address once, not once per keystroke", () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        const commits: string[] = [];
        const unsubscribe = store.subscribe((state, previous) => {
          if (state.registryUrl !== previous.registryUrl) commits.push(state.registryUrl);
        });
        render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
        const field = screen.getByLabelText("plugin registry url");

        // Every one of these parses as a URL, so every one of them used to commit.
        for (const value of ["https://r", "https://re", "https://reg.example", "https://reg.example.com"]) {
          fireEvent.change(field, { target: { value } });
        }
        expect(commits).toEqual([]);

        act(() => void vi.advanceTimersByTime(REGISTRY_URL_COMMIT_DELAY_MS));

        expect(commits).toEqual(["https://reg.example.com"]);
        expect(store.getState().registryUrl).toBe("https://reg.example.com");
        unsubscribe();
      } finally {
        vi.useRealTimers();
      }
    });

    /** A document a person hand-edited into a shape the client cannot address falls back, not through. */
    it("ignores a stored address the field would have refused", () => {
      localStorage.setItem("cadre.settings", JSON.stringify({ registryUrl: "ftp://registry.example" }));
      expect(createSessionStore().getState().registryUrl).toBe(DEFAULT_REGISTRY_URL);
    });
  });

  /**
   * The person's display name is **deleted** (§D4): it wrote `state.name`, the identity a local
   * `client.hello` carries, and on a relay the username is what identifies you — so the field
   * appeared to set your name and did not.
   *
   * The stored value is deliberately untouched, which is the half worth asserting: nothing here
   * cleared it, so `client.hello` still has something to send and the `gui-<random6>` default still
   * applies.
   */
  it("offers no display-name field, and leaves the stored identity alone", () => {
    const store = createSessionStore();
    const before = store.getState().name;
    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);

    expect(screen.queryByLabelText("display name")).toBeNull();
    expect(store.getState().name).toBe(before);
    expect(before).not.toBe("");
  });

  // The switch itself is `RelayOnlySwitch`, which owns the reconnect-on-enable rule and is tested
  // there. What this surface owns is whether it renders at all, and that it is wired to the store.
  it("shows relay-only switch only when enrolled and writes through the store", () => {
    const store = createSessionStore();
    const { rerender } = render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
    expect(screen.queryByLabelText(/relay-only/i)).toBeNull();
    activateRelayServer(store, SERVER);
    rerender(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
    fireEvent.click(screen.getByLabelText("relay-only (hide IP from peers)"));
    expect(selectActiveServer(store.getState())?.relayOnly).toBe(true);
  });

  // §4.3: local mode keeps its own settings; the relay sub-block has nothing to mutate.
  it("keeps the daemon url but hides the relay block in a local context", () => {
    const store = createSessionStore();
    activateRelayServer(store, SERVER);
    store.getState().setActiveScope({ contextId: "local" });

    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);

    expect(screen.getByLabelText("daemon url")).toBeDefined();
    expect(screen.queryByLabelText(/relay-only/i)).toBeNull();
  });

  /**
   * Node.js is **not** here any more: it is a page of its own in the rail.
   *
   * Asserted because the split is the point of the change, and because a section that quietly stayed
   * behind would leave the same setting on two pages — which is the duplication this reorganisation
   * exists to remove.
   */
  it("does not carry the Node runtime any more", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><EngineSettings /></AppProvider>);
    expect(screen.queryByTestId("node-runtime-settings")).toBeNull();
  });

  /**
   * Nor this machine's name (design 2026-09-07 §D3): it is the daemon's configuration, edited on the
   * General page every machine has -- this one included, under This machine. A copy left here would
   * be the two-homes duplication the change exists to end.
   */
  it("does not carry this machine's name any more", async () => {
    /*
      With everything the old field needed to appear: a local machine on the roster, a running daemon
      and a controller that answers the read. Without those the old component rendered nothing too,
      and this case would have passed against the code it exists to rule out.
    */
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], "local");
    const controller = {
      readMachineName: vi.fn(async () => ({ name: null, hostname: "DESKTOP-4K7QH2", version: "v1" })),
    } as unknown as Controller;
    const daemon = {
      async paths() { return { nativeCli: "cadre", stateDir: "/state", isDev: false }; },
      async status() { return { state: "running" as const, url: "ws://127.0.0.1:7878", canStop: true }; },
      async logs() { return ""; },
      async reveal() { /* nothing to reveal in a test */ },
    } as unknown as LocalDaemon;
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonProvider daemon={daemon} onRunning={() => {}}>
          <EngineSettings />
        </LocalDaemonProvider>
      </AppProvider>,
    );
    // The daemon block is here, which proves the provider took...
    expect(await screen.findByLabelText("daemon url")).toBeDefined();
    // ...and the name field is not, and was never asked for.
    expect(screen.queryByLabelText("default machine name")).toBeNull();
    expect(controller.readMachineName).not.toHaveBeenCalled();
  });
});
