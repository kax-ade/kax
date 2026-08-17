import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionTransport } from "@cadre/transport/client";
import { AppProvider } from "../react/context.js";
import type { Engine } from "../engine/engine.js";
import { createController, type Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { ConnectionBar } from "./ConnectionBar.js";

function stubController(): Controller {
  return { connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}) } as unknown as Controller;
}

/**
 * An engine that records **which kind of dial** it was asked for.
 *
 * That is the whole question the Connect button gets wrong: `connect(url)` is the direct socket to
 * `daemonUrl`, and `connectWith(transport)` is a relay transport built for the active account. A
 * stubbed controller could only assert which method name the button called; this asserts what the
 * press would actually open.
 */
function fakeEngine(): Engine & { directDials: string[]; connectWithCalls: SessionTransport[] } {
  const directDials: string[] = [];
  const connectWithCalls: SessionTransport[] = [];
  return {
    directDials,
    connectWithCalls,
    async connect(url) { directDials.push(url); },
    async connectWith(transport) { connectWithCalls.push(transport); },
    async disconnect() {},
    send: () => true,
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: () => () => {},
    status: () => "disconnected",
    transportInfo: () => undefined,
  };
}

/** Never reached in these tests except by `refreshOrgTree`, which swallows the failure. */
const failingFetch = vi.fn(async () => { throw new Error("no relay in a unit test"); }) as unknown as typeof fetch;

function relayAccount() {
  return {
    accountId: "https://relay.test#u",
    relayUrl: "https://relay.test",
    userId: "u",
    publicKey: "p",
    secretKey: "s",
    displayName: "U",
  };
}

describe("ConnectionBar", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  /**
   * The state was conveyed by an `aria-hidden` coloured dot and nothing else, and `connecting` and
   * `reconnecting` share one colour - so the two states a user most needs to tell apart were
   * indistinguishable both to a screen reader and to a person looking at the bar.
   */
  it("says the connection state in words, and distinguishes connecting from reconnecting", () => {
    const store = createSessionStore();
    const view = render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    const status = screen.getByRole("status", { name: "connection state" });
    expect(status.textContent).toBe("Disconnected");

    for (const [state, text] of [["connecting", "Connecting"], ["reconnecting", "Reconnecting"], ["connected", "Connected"], ["error", "Connection failed"]] as const) {
      store.getState().setConnection(state);
      view.rerender(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);
      expect(screen.getByRole("status", { name: "connection state" }).textContent).toBe(text);
    }
  });

  /**
   * #58. The region was named `daemon connection`, so a relay workspace announced a *daemon*
   * connection over an endpoint §7.2 had just corrected to the relay's: the visible text was right
   * and the accessible name contradicted it.
   *
   * The name is deliberately **static and transport-free**. Making it follow the active context
   * would put a second copy of "which endpoint is this" beside the URL - the one thing §7.2 pinned
   * character-for-character to what `connectActive` dials - and hand a screen-reader user a live
   * region whose *name* changes underneath them on every context switch. The transport is already
   * announced, once, by the `transport` chip.
   */
  it("names the status region without asserting a transport, in either context", () => {
    const store = createSessionStore();
    const account = relayAccount();
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);

    for (const contextId of ["local", account.accountId]) {
      store.getState().setActiveScope({ contextId });
      const view = render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

      const status = screen.getByRole("status", { name: "connection state" });
      expect(status.getAttribute("aria-label")).not.toMatch(/daemon|relay|p2p|machine/i);
      // A name must not repeat its own role: "connection status" on a `role="status"` element
      // reads back as "connection status, status" wherever the role is spoken.
      expect(status.getAttribute("aria-label")).not.toMatch(/\bstatus\b/i);
      view.unmount();
    }
  });

  // §4.3/D5: relay-only chrome is absent, not disabled, when there is nothing to act on.
  it("hides the Relay popover while no relay account exists", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.queryByRole("button", { name: "Relay" })).toBeNull();
    // Local mode's own chrome stays.
    expect(screen.getByText("ws://127.0.0.1:7878")).toBeDefined();
  });

  it("shows the Relay popover once a relay account exists", () => {
    const store = createSessionStore();
    store.getState().addRelayAccount(relayAccount());
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.getByRole("button", { name: "Relay" })).toBeDefined();
  });

  /**
   * §7.2: the button dialled `daemonUrl` from every context, so pressing Connect in a relay
   * workspace let the relay pool go and connected a local daemon underneath it - the relay context
   * would then report "connected" over another machine's sessions.
   */
  it("dials the relay account, not the local daemon, while a relay workspace is active", async () => {
    const store = createSessionStore();
    const account = relayAccount();
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: account.accountId });
    store.getState().setConnection("disconnected");
    const engine = fakeEngine();
    const controller = createController(store, engine, { fetchImpl: failingFetch });

    render(<AppProvider value={{ store, controller }}><ConnectionBar /></AppProvider>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Connect" })); });

    expect(engine.directDials).toEqual([]);
    expect(engine.connectWithCalls).toHaveLength(1);
    controller.dispose?.();
  });

  /**
   * The other half of the same fix, and the reason it is not `switchContext(active)`: a local
   * Connect must still be the plain local dial. A switch would disconnect first, and its teardown
   * drops the pending re-attach set - see `controller.reconnect.test.ts`.
   */
  it("dials the daemon url while the local context is active", async () => {
    const store = createSessionStore();
    store.getState().setConnection("disconnected");
    const engine = fakeEngine();
    const controller = createController(store, engine, { fetchImpl: failingFetch });

    render(<AppProvider value={{ store, controller }}><ConnectionBar /></AppProvider>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Connect" })); });

    expect(engine.directDials).toEqual(["ws://127.0.0.1:7878"]);
    expect(engine.connectWithCalls).toEqual([]);
    controller.dispose?.();
  });

  /**
   * The label half of §7.2. The bar read `daemonUrl` from every context, so a relay workspace whose
   * connection had dropped reported the address of a local daemon that had nothing to do with it -
   * the first thing a teammate reads when something is wrong, naming the wrong endpoint.
   */
  it("names the relay, not the daemon url, while a relay workspace is active", () => {
    const store = createSessionStore();
    const account = relayAccount();
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: account.accountId });
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.getByText(account.relayUrl)).toBeDefined();
    expect(screen.queryByText("ws://127.0.0.1:7878")).toBeNull();
  });

  it("keeps naming the daemon url while the local context is active, relay account or not", () => {
    const store = createSessionStore();
    store.getState().addRelayAccount(relayAccount());
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.getByText("ws://127.0.0.1:7878")).toBeDefined();
    expect(screen.queryByText("https://relay.test")).toBeNull();
    expect(screen.queryByText("signed out")).toBeNull();
  });

  /**
   * Signing out drops the account and its pins but leaves the context (`removeRelayAccount`), and
   * `ConnectionBar` sits outside `AppShell`'s login gate - so this state is on screen. Naming the
   * relay is still right; blaming the relay for a connection that fails because nobody is signed in
   * would be the same misdirect one layer down, so the sign-out is said out loud.
   */
  it("names the relay and says signed out once its account is gone", () => {
    const store = createSessionStore();
    const account = relayAccount();
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: account.accountId });
    store.getState().removeRelayAccount(account.accountId);
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.getByText(account.relayUrl)).toBeDefined();
    expect(screen.queryByText("ws://127.0.0.1:7878")).toBeNull();
    expect(screen.getByText("signed out")).toBeDefined();
  });

  /**
   * The marker says *why this endpoint cannot be reached*, so it has nothing to say about one that
   * has been: "Connected ... signed out" is a header contradicting itself, which is the failure this
   * change exists to remove rather than relocate.
   */
  it("does not call a live connection signed out", () => {
    const store = createSessionStore();
    const account = relayAccount();
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: account.accountId });
    store.getState().setConnection("connected");
    store.getState().removeRelayAccount(account.accountId);
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.getByText(account.relayUrl)).toBeDefined();
    expect(screen.queryByText("signed out")).toBeNull();
  });
});
