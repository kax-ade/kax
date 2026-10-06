import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { AccountSettings } from "./AccountSettings.js";

describe("local profile in Account settings", () => {
  it("saves a trimmed display name without a relay account and restores it on next launch", () => {
    const store = createSessionStore();
    store.getState().setName("Original");
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <AccountSettings />
      </AppProvider>,
    );
    const field = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(field, { target: { value: "  Ada Lovelace  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(store.getState().name).toBe("Ada Lovelace");
    expect(createSessionStore().getState().name).toBe("Ada Lovelace");
    expect(store.getState().contexts.get("local")?.knownUsers.get(store.getState().userId)?.name).toBe("Ada Lovelace");
    expect((field as HTMLInputElement).value).toBe("Ada Lovelace");
    expect(screen.getByText("AL")).toBeDefined();
  });

  it("refuses a blank name and leaves relay identities intact", () => {
    const store = createSessionStore();
    store.getState().setName("Original");
    store.getState().addServer({
      serverId: "relay#u", relayUrl: "https://relay.test", userId: "u",
      publicKey: "pk", secretKey: "sk", displayName: "Relay name",
    });
    store.getState().setName("  ");
    expect(store.getState().name).toBe("Original");
    store.getState().setName("New local name");
    expect(store.getState().servers[0]?.displayName).toBe("Relay name");
  });
});
