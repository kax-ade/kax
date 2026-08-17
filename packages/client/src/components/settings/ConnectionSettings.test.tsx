import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ConnectionSettings } from "./ConnectionSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

function activateRelayAccount(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.accountId });
}

const ACCOUNT: PersistedRelayAccount = {
  accountId: "http://relay.test#u",
  relayUrl: "http://relay.test",
  userId: "u",
  publicKey: "p",
  secretKey: "s",
  displayName: "U",
};

describe("ConnectionSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("edits daemon URL and display name through the store", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);
    fireEvent.change(screen.getByLabelText("daemon url"), { target: { value: "ws://10.0.0.2:7878" } });
    expect(store.getState().daemonUrl).toBe("ws://10.0.0.2:7878");
    fireEvent.change(screen.getByLabelText("display name"), { target: { value: "Ada" } });
    expect(store.getState().name).toBe("Ada");
  });

  // The switch itself is `RelayOnlySwitch`, which owns the reconnect-on-enable rule and is tested
  // there. What this surface owns is whether it renders at all, and that it is wired to the store.
  it("shows relay-only switch only when enrolled and writes through the store", () => {
    const store = createSessionStore();
    const { rerender } = render(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);
    expect(screen.queryByLabelText(/relay-only/i)).toBeNull();
    activateRelayAccount(store, ACCOUNT);
    rerender(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);
    fireEvent.click(screen.getByLabelText("relay-only (hide IP from peers)"));
    expect(selectActiveRelayAccount(store.getState())?.relayOnly).toBe(true);
  });

  // §4.3: local mode keeps its own settings; the relay sub-block has nothing to mutate.
  it("keeps daemon url and display name but hides the relay block in a local context", () => {
    const store = createSessionStore();
    activateRelayAccount(store, ACCOUNT);
    store.getState().setActiveScope({ contextId: "local" });

    render(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);

    expect(screen.getByLabelText("daemon url")).toBeDefined();
    expect(screen.getByLabelText("display name")).toBeDefined();
    expect(screen.queryByLabelText(/relay-only/i)).toBeNull();
  });
});
