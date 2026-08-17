/**
 * The relay-only (hide-my-IP) switch.
 *
 * **The defect under test is that the control did nothing.** `relayOnly` reaches WebRTC once, when a
 * transport is constructed, and becomes `iceTransportPolicy: "relay"` on the peer connections that
 * transport builds. The old switch wrote the setting and called `ensureContextForAccount` - which
 * returns early for an existing context - so on a live P2P session the peer connection kept its old
 * policy and host candidates kept flowing, with nothing on screen admitting it.
 *
 * So the assertions here are about **effect and consent**, not about a checkbox: enabling on a live
 * connection must reconnect, must ask first, and must not write anything if the user says no;
 * disabling must not reconnect, and must say that the live connection is still relay-only.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { RelayOnlySwitch, relayOnlyStatus } from "./RelayOnlySwitch.js";

const ACCOUNT: PersistedRelayAccount = {
  accountId: "http://relay.test#u-1",
  relayUrl: "http://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Yihao",
};

function controllerWith(reconnect: () => Promise<void>): Controller {
  return { reconnect } as unknown as Controller;
}

function activate(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount = ACCOUNT) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.accountId });
}

function renderSwitch(store: ReturnType<typeof createSessionStore>, reconnect = vi.fn(async () => {})) {
  render(
    <AppProvider value={{ store, controller: controllerWith(reconnect) }}>
      <RelayOnlySwitch id="test-relay-only" />
    </AppProvider>,
  );
  return reconnect;
}

const toggle = () => screen.getByLabelText("relay-only (hide IP from peers)");
const statusText = () => screen.getByLabelText("relay-only status").textContent ?? "";
const relayOnly = (store: ReturnType<typeof createSessionStore>) =>
  selectActiveRelayAccount(store.getState())?.relayOnly;

describe("relayOnlyStatus", () => {
  it("reports the live transport, not the setting, whenever the two disagree", () => {
    // Asked for privacy, connection is not providing it: the case the old control was silent about.
    // `needsReconnect` is what turns the sentence into an action - a warning with no remedy is only
    // a quieter version of the same defect.
    expect(relayOnlyStatus(true, "connected", { mode: "p2p" })).toEqual({
      message: expect.stringMatching(/still visible to peers/i),
      divergent: true,
      needsReconnect: true,
    });
    // Turned it off, but this connection is still routed through the relay - harmless, and still
    // said. No remedy offered, because there is nothing here that needs remedying.
    expect(relayOnlyStatus(false, "connected", { mode: "relay", relayOnly: true })).toEqual({
      message: expect.stringMatching(/still relay-only/i),
      divergent: true,
    });
    // ...and it does not promise a direct connection, which ICE cannot be made to guarantee.
    expect(relayOnlyStatus(false, "connected", { mode: "relay", relayOnly: true }).message)
      .toMatch(/direct connections are allowed/i);
  });

  /**
   * The window this cannot close by reconnecting on the switch alone: a dial that is **already in
   * flight** captured the old policy when its transport was constructed, so enabling privacy while
   * `connecting` lands on a connection that does not have it. The setting is still written (the next
   * dial reads it), and the moment that connection settles the status line says so and offers the
   * fix.
   */
  it("offers a remedy rather than only a warning when the setting could not be applied", () => {
    expect(relayOnlyStatus(true, "connecting", undefined).needsReconnect).toBeUndefined();
    expect(relayOnlyStatus(true, "connected", { mode: "p2p" }).needsReconnect).toBe(true);
    expect(relayOnlyStatus(true, "connected", { mode: "relay", relayOnly: true }).needsReconnect).toBeUndefined();
  });

  it("confirms the agreeing cases, and speaks about the next connection when there is none", () => {
    expect(relayOnlyStatus(true, "connected", { mode: "relay", relayOnly: true })).toEqual({
      message: expect.stringMatching(/in effect/i),
      divergent: false,
    });
    expect(relayOnlyStatus(false, "connected", { mode: "p2p" })).toEqual({
      message: expect.stringMatching(/can see your address/i),
      divergent: false,
    });
    expect(relayOnlyStatus(true, "disconnected", undefined).message).toMatch(/when you next connect/i);
    expect(relayOnlyStatus(false, "disconnected", undefined).message).toMatch(/when you next connect/i);
    expect(relayOnlyStatus(true, "disconnected", undefined).divergent).toBe(false);
  });
});

describe("RelayOnlySwitch", () => {
  beforeEach(() => localStorage.clear());

  /**
   * Enabling is the direction that must take effect **now**, because the cost of getting it wrong is
   * silent: a user who asked not to expose their address and was not protected has no symptom to
   * notice. The reconnect is the whole fix - nothing else rebuilds the peer connection.
   */
  it("reconnects when privacy is switched on during a live connection", () => {
    const store = createSessionStore();
    activate(store);
    store.getState().setConnection("connected");
    store.getState().setTransportMode({ mode: "p2p" });
    const reconnect = renderSwitch(store);

    fireEvent.click(toggle());
    // Nothing has happened yet: the reconnect is announced before it is taken.
    expect(relayOnly(store)).toBeUndefined();
    expect(reconnect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /reconnect and hide my address/i }));
    expect(relayOnly(store)).toBe(true);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("says the connection will be replaced, and what that costs, before reconnecting", () => {
    const store = createSessionStore();
    activate(store);
    store.getState().setConnection("connected");
    store.getState().setTransportMode({ mode: "p2p" });
    store.getState().setShells([
      { terminalId: "t-1", cwd: "/w", cols: 80, rows: 24, shell: "bash", createdAt: "", controlling: true },
    ]);
    store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "not sent", reason: "no", draft: "hello" });
    renderSwitch(store);

    fireEvent.click(toggle());
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/has to be\s+replaced/i);
    expect(dialog.textContent).toMatch(/sessions keep running/i);
    expect(dialog.textContent).toMatch(/1 terminal panel closes/i);
    expect(dialog.textContent).toMatch(/1 message CADRE is holding after a\s+refusal is dropped/i);
  });

  it("writes nothing and reconnects nothing when the reconnect is declined", () => {
    const store = createSessionStore();
    activate(store);
    store.getState().setConnection("connected");
    store.getState().setTransportMode({ mode: "p2p" });
    const reconnect = renderSwitch(store);

    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("button", { name: /not now/i }));
    expect(relayOnly(store)).toBeUndefined();
    expect(reconnect).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  /**
   * Off is the direction that can wait: staying *more* private for a while costs nothing, so spending
   * a reconnect on it - or asking the user about one - would be a cost with no benefit. What it must
   * not do is imply the live connection changed.
   */
  it("applies a switch-off immediately without a reconnect, and says the connection is still relay-only", () => {
    const store = createSessionStore();
    activate(store, { ...ACCOUNT, relayOnly: true });
    store.getState().setConnection("connected");
    store.getState().setTransportMode({ mode: "relay", relayOnly: true });
    const reconnect = renderSwitch(store);

    fireEvent.click(toggle());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(relayOnly(store)).toBe(false);
    expect(reconnect).not.toHaveBeenCalled();
    expect(statusText()).toMatch(/still relay-only/i);
  });

  it("applies a switch-on immediately, with no dialog, when there is no connection to replace", () => {
    const store = createSessionStore();
    activate(store);
    const reconnect = renderSwitch(store);

    fireEvent.click(toggle());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(relayOnly(store)).toBe(true);
    expect(reconnect).not.toHaveBeenCalled();
    expect(statusText()).toMatch(/when you next connect/i);
  });

  /**
   * The end of the window above, in the DOM: a live connection that is not honouring a setting that
   * is switched on offers a reconnect, through the same consent dialog the switch itself uses.
   */
  it("lets the user apply a setting the live connection never picked up", () => {
    const store = createSessionStore();
    activate(store, { ...ACCOUNT, relayOnly: true });
    store.getState().setConnection("connected");
    store.getState().setTransportMode({ mode: "p2p" });
    const reconnect = renderSwitch(store);

    expect(statusText()).toMatch(/still visible to peers/i);
    fireEvent.click(screen.getByRole("button", { name: /reconnect to apply it/i }));
    expect(reconnect).not.toHaveBeenCalled(); // still asks, exactly as the switch does
    fireEvent.click(screen.getByRole("button", { name: /reconnect and hide my address/i }));
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(relayOnly(store)).toBe(true);
  });

  /**
   * Only the failures that carry a draft are counted. `SendFailure.draft` is optional, and telling
   * someone to "copy the text out" of a notice that has none is advice they cannot act on.
   */
  it("counts only the held messages that actually have text in them", () => {
    const store = createSessionStore();
    activate(store);
    store.getState().setConnection("connected");
    store.getState().setTransportMode({ mode: "p2p" });
    store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "not sent", reason: "no", draft: "hello" });
    store.getState().setSendFailure("s-2", { sessionId: "s-2", what: "refused", reason: "no" });
    renderSwitch(store);

    fireEvent.click(toggle());
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/1 message CADRE is holding/i);
    expect(dialog.textContent).not.toMatch(/2 messages/i);
  });

  /**
   * The setting has two homes and both are read: the persisted account is what the next transport is
   * built from, and the context identity is what `ensureContextForAccount` seeded once and would
   * otherwise keep forever. They disagreeing is how this state got confusing in the first place.
   */
  it("keeps the persisted account and the context identity in step", () => {
    const store = createSessionStore();
    activate(store);
    renderSwitch(store);

    fireEvent.click(toggle());
    expect(relayOnly(store)).toBe(true);
    expect(store.getState().contexts.get(ACCOUNT.accountId)?.identity?.relayOnly).toBe(true);
  });
});
