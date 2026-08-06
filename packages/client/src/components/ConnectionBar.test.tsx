import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { ConnectionBar } from "./ConnectionBar.js";

function stubController(): Controller {
  return { connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}) } as unknown as Controller;
}

describe("ConnectionBar", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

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
    store.getState().addRelayAccount({
      relayUrl: "https://relay.test",
      userId: "u",
      publicKey: "p",
      secretKey: "s",
      displayName: "U",
    });
    render(<AppProvider value={{ store, controller: stubController() }}><ConnectionBar /></AppProvider>);

    expect(screen.getByRole("button", { name: "Relay" })).toBeDefined();
  });
});
