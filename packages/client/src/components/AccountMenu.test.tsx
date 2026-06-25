import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { AccountMenu } from "./AccountMenu.js";

describe("AccountMenu", () => {
  beforeEach(() => localStorage.clear());

  it("lists relay accounts and signs out a selected relay", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const accountA = {
      relayUrl: "http://a.example",
      userId: "u-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      displayName: "Alpha",
    };
    const accountB = {
      relayUrl: "http://b.example",
      userId: "u-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      displayName: "Beta",
    };
    store.getState().addRelayAccount(accountA);
    store.getState().addRelayAccount(accountB);
    const removeRelayAccount = vi.spyOn(store.getState(), "removeRelayAccount");
    const disconnectContext = vi.fn(async () => {});
    const controller = { disconnectContext } as unknown as Controller;

    render(
      <AppProvider value={{ store, controller }}>
        <AccountMenu />
      </AppProvider>,
    );

    await user.click(screen.getByRole("button", { name: "accounts" }));
    expect(screen.getByText("a.example")).toBeDefined();
    expect(screen.getByText("b.example")).toBeDefined();

    await user.click(screen.getByRole("menuitem", { name: "sign out b.example" }));

    await waitFor(() => expect(disconnectContext).toHaveBeenCalledWith(accountB.relayUrl));
    expect(removeRelayAccount).toHaveBeenCalledWith(accountB.relayUrl);
  });
});
