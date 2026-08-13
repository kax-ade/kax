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

    const status = screen.getByRole("status", { name: "daemon connection" });
    expect(status.textContent).toBe("Disconnected");

    for (const [state, text] of [["connecting", "Connecting"], ["reconnecting", "Reconnecting"], ["connected", "Connected"], ["error", "Connection failed"]] as const) {
      store.getState().setConnection(state);
      view.rerender(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);
      expect(screen.getByRole("status", { name: "daemon connection" }).textContent).toBe(text);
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
    store.getState().setActiveScope({ contextId: account.relayUrl });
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
});
