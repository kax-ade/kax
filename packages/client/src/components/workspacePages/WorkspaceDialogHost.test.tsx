import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import {
  closeWorkspacePage,
  getWorkspaceDialog,
  getWorkspaceRoute,
  openPluginStore,
  openLocalHome,
  openWorkspacePage,
  resetWorkspacePage,
} from "./route.js";
import { WorkspaceDialogHost } from "./WorkspaceDialogHost.js";

vi.mock("./SearchPage.js", () => ({ SearchPage: () => <input aria-label="query" autoFocus /> }));
vi.mock("./PluginStorePage.js", () => ({
  PluginStorePage: ({ preferredMachineId }: { preferredMachineId?: string }) => <div>plugin store for {preferredMachineId ?? "any"}</div>,
}));
vi.mock("./ArchivedPage.js", () => ({ ArchivedPage: () => <div>archived body</div> }));
vi.mock("./WorkspaceSettingsPage.js", () => ({
  WorkspaceSettingsPage: ({ section }: { section?: string }) => <div data-section={section ?? "default"}>settings body</div>,
}));

beforeEach(() => resetWorkspacePage());

function mount() {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <WorkspaceDialogHost />
    </AppProvider>,
  );
  return store;
}

/**
 * Search, the Plugin Store and Archived as dialogs (owner, 2026-10-28): over the editor area rather
 * than in its one page slot, so the page under them survives.
 */
describe("WorkspaceDialogHost", () => {
  it("renders nothing until one is asked for", () => {
    mount();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["search", "Search all chats"],
    ["plugins", "Plugin Store"],
    ["archived", "Archived"],
    ["settings", "Workspace settings"],
  ] as const)("opens %s as a dialog named for it", (id, title) => {
    mount();
    act(() => openWorkspacePage(id));
    expect(screen.getByRole("dialog", { name: title })).toBeDefined();
  });

  it("passes the selected settings section into the dialog body", () => {
    mount();
    act(() => openWorkspacePage("settings", "members"));
    expect(screen.getByText("settings body").getAttribute("data-section")).toBe("members");
  });

  it("leaves the page under it where it was, and closes back to it", async () => {
    mount();
    act(() => openLocalHome());
    act(() => openWorkspacePage("settings"));
    expect(screen.getByRole("dialog", { name: "Workspace settings" })).toBeDefined();
    expect(getWorkspaceRoute()?.page).toBe("home");

    // No tooltip on the close button, like every close button; it is found by its label alone.
    await userEvent.setup().click(screen.getByTestId("workspace-dialog-close"));
    expect(getWorkspaceDialog()).toBeUndefined();
    expect(getWorkspaceRoute()?.page).toBe("home");
  });

  it("closes on Escape", async () => {
    mount();
    act(() => openWorkspacePage("archived"));
    await userEvent.setup().keyboard("{Escape}");
    expect(getWorkspaceDialog()).toBeUndefined();
  });

  it("hands the store the machine it was opened for", () => {
    mount();
    act(() => openPluginStore("m-7"));
    expect(screen.getByText("plugin store for m-7")).toBeDefined();
  });

  it("leaves the caret in Search's own box", () => {
    mount();
    act(() => openWorkspacePage("search"));
    expect(document.activeElement).toBe(screen.getByLabelText("query"));
  });

  /** A search hit or an archived chat opened from inside is a request for that conversation. */
  it("closes when the reader goes to a conversation", () => {
    const store = mount();
    act(() => openWorkspacePage("search"));
    act(() => store.getState().setActiveSession("s-1"));
    expect(getWorkspaceDialog()).toBeUndefined();
  });

  /*
    Closing by the `x` gives the keyboard back to the opener; going to a conversation from inside does
    not, or a search hit would leave the caret on the Search icon instead of with the chat it opened.
  */
  it("hands focus back to its opener, but not after a conversation was opened from inside", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <button type="button">opener</button>
        <WorkspaceDialogHost />
      </AppProvider>,
    );
    const opener = screen.getByRole("button", { name: "opener" });
    const user = userEvent.setup();

    act(() => opener.focus());
    act(() => openWorkspacePage("archived"));
    await user.click(screen.getByTestId("workspace-dialog-close"));
    await waitFor(() => expect(document.activeElement).toBe(opener));

    act(() => opener.focus());
    act(() => openWorkspacePage("archived"));
    await waitFor(() => expect(document.activeElement).not.toBe(opener));
    act(() => store.getState().setActiveSession("s-1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Give a pending restore every chance to land before saying it did not.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.activeElement).not.toBe(opener);
  });

  it("goes with the page when the editor area is put back", () => {
    mount();
    act(() => openWorkspacePage("search"));
    act(() => closeWorkspacePage());
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
