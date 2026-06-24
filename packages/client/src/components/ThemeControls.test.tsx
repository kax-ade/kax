import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ThemeControls } from "./ThemeControls.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import type { Controller } from "../store/controller.js";

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    renameSession: vi.fn(),
    sendInput: vi.fn(),
    decide: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
  };
}

describe("ThemeControls", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("lists available themes and switches selection + mode through the store", () => {
    const store = createSessionStore();
    store.getState().setAvailableThemes(BUILTIN_THEMES);

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ThemeControls />
      </AppProvider>,
    );

    // one option per built-in theme, by display name
    expect(screen.getByText("Quiet Editorial")).toBeDefined();
    expect(screen.getByText("Technical Precision")).toBeDefined();
    expect(screen.getByText("Warm Refined")).toBeDefined();

    // picking a theme updates the store
    fireEvent.change(screen.getByLabelText("theme"), { target: { value: "warm-refined" } });
    expect(store.getState().themeId).toBe("warm-refined");

    // the mode toggle updates the store
    fireEvent.click(screen.getByText("dark"));
    expect(store.getState().themeMode).toBe("dark");

    // picking a font updates the store
    fireEvent.change(screen.getByLabelText("display font"), { target: { value: "Instrument Serif" } });
    expect(store.getState().fonts.display).toBe("Instrument Serif");
  });
});
