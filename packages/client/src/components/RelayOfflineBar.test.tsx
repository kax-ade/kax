import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { onMachineRosterStale } from "../relay/registry.js";
import { RelayOfflineBar } from "./RelayOfflineBar.js";

/**
 * The one place a relay outage is stated.
 *
 * The cases below are mostly about **when it is silent**, because that is where a status bar does
 * its damage: one that appears during an ordinary boot, or over a local context that has no relay at
 * all, trains a reader to ignore it.
 */

const RELAY_URL = "http://relay.test:8790";
const SERVER_ID = `${RELAY_URL}#u-1`;

const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Tester",
};

function mount(options: {
  relay?: boolean;
  reachability?: "unknown" | "online" | "offline";
  takenAt?: number;
  bindings?: { relayUrl: string; machineId: string }[];
} = {}) {
  const store = createSessionStore();
  if (options.relay ?? true) {
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID });
    if (options.reachability !== undefined) {
      store.getState().setRelayReachability(options.reachability, SERVER_ID);
    }
    if (options.takenAt !== undefined) {
      store.getState().patchContext(SERVER_ID, (ctx) => { ctx.snapshotTakenAt = options.takenAt; });
    }
  }
  if (options.bindings !== undefined) store.getState().setDaemonBindings(options.bindings);
  const controller = { reconnect: vi.fn(async () => {}) } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <RelayOfflineBar />
    </AppProvider>,
  );
  return { store, controller };
}

const bar = () => screen.queryByTestId("relay-offline-bar");

describe("RelayOfflineBar", () => {
  it("says nothing while reachability is unknown", () => {
    mount({ reachability: "unknown" });
    // A bar that flashed for the length of one HTTP round trip would be on screen at every launch,
    // which is exactly how a status indicator stops being read.
    expect(bar()).toBeNull();
  });

  it("says nothing while the relay is answering", () => {
    mount({ reachability: "online" });
    expect(bar()).toBeNull();
  });

  it("says nothing in a local context, which has no relay to be disconnected from", () => {
    mount({ relay: false });
    expect(bar()).toBeNull();
  });

  it("names the relay and how old the data on screen is", () => {
    mount({ reachability: "offline", takenAt: Date.now() - 5 * 60_000 });
    const text = bar()!.textContent ?? "";
    expect(text).toContain("Relay network disconnected");
    // The host, not the whole URL: this names *which* relay for somebody on more than one, and a
    // scheme would be noise in a sentence about the network being down.
    expect(text).toContain("relay.test:8790");
    expect(text).toContain("as of 5m ago");
  });

  it("says so when there is no cached data at all", () => {
    mount({ reachability: "offline" });
    // Distinguishable from stale data on purpose: "showing you nothing" and "showing you last
    // Tuesday" call for different expectations of the sidebar below.
    expect(bar()!.textContent).toContain("No cached machines or sessions");
  });

  it("says this machine still works when the daemon is bound to this relay", () => {
    mount({ reachability: "offline", bindings: [{ relayUrl: RELAY_URL, machineId: "m-here" }] });
    // "Everything is broken" and "everything but the box you are sitting at" call for different
    // next actions, so the bar distinguishes them.
    expect(bar()!.textContent).toContain("This machine is still reachable directly");
  });

  it("says this machine is unreachable too when there is no binding for this relay", () => {
    mount({ reachability: "offline", bindings: [{ relayUrl: "http://other.test", machineId: "m-theirs" }] });
    expect(bar()!.textContent).toContain("daemon is not reachable either");
  });

  /**
   * Both halves, asserted separately — because the first version of this test asserted only the
   * redial, and would have passed with the roster half deleted. That half is the one that actually
   * clears the bar: it is what re-fetches the roster and publishes `online`, and (since the registry
   * only opens its event socket on a successful start) it is also the one thing that can give a
   * client which booted offline a socket to hear recovery on. Raised by an independent review.
   */
  it("retries both halves of coming back", async () => {
    const stale = vi.fn();
    const off = onMachineRosterStale(stale);
    const { controller } = mount({ reachability: "offline" });
    await userEvent.click(screen.getByRole("button", { name: /retry connecting/i }));
    // The transport, so a pool that gave up dials again.
    expect(controller.reconnect).toHaveBeenCalled();
    // And the roster, so the bar can actually come down.
    expect(stale).toHaveBeenCalled();
    off();
  });

  it("survives a relay url it cannot parse rather than taking the window down", () => {
    const store = createSessionStore();
    store.getState().addServer({ ...RELAY_USER, relayUrl: "not a url" });
    store.getState().ensureContextForServer({ ...RELAY_USER, relayUrl: "not a url" });
    store.getState().setActiveScope({ contextId: SERVER_ID });
    store.getState().setRelayReachability("offline", SERVER_ID);
    render(
      <AppProvider value={{ store, controller: { reconnect: vi.fn() } as unknown as Controller }}>
        <RelayOfflineBar />
      </AppProvider>,
    );
    // The bar has more important things to say than a parse failure, so it shows the raw value.
    expect(bar()!.textContent).toContain("Relay network disconnected");
  });
});
