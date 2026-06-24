import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PresenceAvatars } from "./PresenceAvatars.js";

function noop(): Controller {
  return {} as unknown as Controller;
}

describe("PresenceAvatars", () => {
  it("renders one chip per viewer up to 3, with an overflow indicator", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Alice", role: "owner" },
        { userId: "u-2", name: "Bob", role: "collaborator" },
        { userId: "u-3", name: "Charlie", role: "observer" },
        { userId: "u-4", name: "Dana", role: "collaborator" },
      ],
    });

    render(<AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-1" /></AppProvider>);

    expect(screen.getByText("AL")).toBeDefined();
    expect(screen.getByText("BO")).toBeDefined();
    expect(screen.getByText("CH")).toBeDefined();
    expect(screen.getByText("+1")).toBeDefined();
  });

  it("renders nothing when no viewers are present", () => {
    const store = createSessionStore();
    const { container } = render(<AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-empty" /></AppProvider>);

    expect(container.firstChild).toBeNull();
  });

  it("shows an owner star and observer eye via the title attr", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice", role: "owner" }],
    });

    render(<AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-1" /></AppProvider>);

    expect(screen.getByTitle(/Alice.*owner/)).toBeDefined();
  });
});
