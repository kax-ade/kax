import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { LoginDialog } from "./LoginDialog.js";

const account = {
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "p",
  secretKey: "s",
  displayName: "U",
};

/**
 * Stand in for the real device flow: a button that completes sign-in on demand, and an escape
 * hatch that completes it *after* the host has unmounted, which is what a late approval does.
 */
let lateLogin: ((a: typeof account) => void) | undefined;
vi.mock("./LoginPanel.js", () => ({
  LoginPanel: ({ onLogin }: { onLogin: (a: typeof account) => void }) => {
    lateLogin = onLogin;
    return <button type="button" onClick={() => onLogin(account)}>complete</button>;
  },
}));

function stubController(): Controller {
  return { switchContext: vi.fn(async () => {}) } as unknown as Controller;
}

describe("LoginDialog", () => {
  beforeEach(() => { localStorage.clear(); lateLogin = undefined; });
  afterEach(() => localStorage.clear());

  it("switches context so the local socket is not left live under a relay context", async () => {
    const store = createSessionStore();
    const controller = stubController();
    render(<AppProvider value={{ store, controller }}><LoginDialog onClose={() => {}} /></AppProvider>);

    screen.getByRole("button", { name: "complete" }).click();

    expect(store.getState().relayAccounts).toHaveLength(1);
    // Not setActiveScope: that would re-point the context while the daemon socket stayed open.
    expect(controller.switchContext).toHaveBeenCalledWith({ contextId: account.relayUrl });
  });

  it("ignores an approval that arrives after the modal was dismissed", () => {
    const store = createSessionStore();
    const controller = stubController();
    const view = render(
      <AppProvider value={{ store, controller }}><LoginDialog onClose={() => {}} /></AppProvider>,
    );

    view.unmount();
    lateLogin?.(account);

    expect(store.getState().relayAccounts).toHaveLength(0);
    expect(controller.switchContext).not.toHaveBeenCalled();
  });
});
