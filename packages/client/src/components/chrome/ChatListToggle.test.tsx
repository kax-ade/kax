import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ChatListToggle } from "./ChatListToggle.js";

const controller = {} as Controller;

// The store persists the hidden state, so each case starts from a clean document.
beforeEach(() => localStorage.clear());

/** Two animation frames: what `toggleSessionSidebar` waits before it moves focus. */
async function frames(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

describe("ChatListToggle", () => {
  it("hides and shows the chat list, saying which it will do", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller }}><ChatListToggle placement="sidebar" /></AppProvider>);
    fireEvent.click(screen.getByRole("button", { name: "hide sidebar" }));
    expect(store.getState().sessionSidebarHidden).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "show sidebar" }));
    expect(store.getState().sessionSidebarHidden).toBe(false);
  });

  /*
    The toggle moves with the column (§6.1), so focus has to follow it rather than stay on a button
    that is about to be `display: none`. `fireEvent.click` focuses nothing, which is the macOS WebKit
    case: after the click, focus is still wherever it was inside the column.
  */
  it("hands focus to the strip toggle when the list hides, and back when it returns", async () => {
    const store = createSessionStore();
    function Shell() {
      return (
        <>
          <div data-session-sidebar-frame>
            <input aria-label="inside the column" />
            <ChatListToggle placement="sidebar" />
          </div>
          <ChatListToggle placement="strip" />
        </>
      );
    }
    render(<AppProvider value={{ store, controller }}><Shell /></AppProvider>);
    screen.getByRole("textbox", { name: "inside the column" }).focus();
    const [sidebar, strip] = screen.getAllByRole("button", { name: "hide sidebar" });
    fireEvent.click(sidebar!);
    expect(store.getState().sessionSidebarHidden).toBe(true);
    await frames();
    expect(document.activeElement).toBe(strip);

    fireEvent.click(strip!);
    expect(store.getState().sessionSidebarHidden).toBe(false);
    await frames();
    expect(document.activeElement).toBe(sidebar);
  });

  it("leaves focus alone when it was not in the column", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <input aria-label="elsewhere" />
        <ChatListToggle placement="sidebar" />
        <ChatListToggle placement="strip" />
      </AppProvider>,
    );
    const elsewhere = screen.getByRole("textbox", { name: "elsewhere" });
    elsewhere.focus();
    fireEvent.click(screen.getAllByRole("button", { name: "hide sidebar" })[0]!);
    await frames();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("moves focus from a hidden sidebar to the persistent title-bar toggle", async () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller }}>
      <div data-session-sidebar-frame><input aria-label="inside the column" /></div>
      <ChatListToggle placement="titlebar" />
    </AppProvider>);
    screen.getByRole("textbox", { name: "inside the column" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "hide sidebar" }));
    await frames();
    expect(screen.getByRole("button", { name: "show sidebar" })).toBe(document.activeElement);
  });

  it("shows its chord in the tooltip", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = createSessionStore();
    store.getState().setKeybindings({ ...store.getState().keybindings, toggleSidebar: "Alt+s" });
    render(<AppProvider value={{ store, controller }}><ChatListToggle placement="sidebar" /></AppProvider>);
    screen.getByRole("button", { name: "hide sidebar" }).focus();
    expect((await screen.findByRole("tooltip")).textContent).toBe("Hide sidebar (Alt+S)");
    vi.useRealTimers();
  });
});
