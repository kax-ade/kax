import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SettingsModal } from "./SettingsModal.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import type { Controller } from "../store/controller.js";

const noop = () => ({}) as unknown as Controller;

function renderModal(open: boolean, onClose = vi.fn()) {
  const store = createSessionStore();
  store.getState().setAvailableThemes(BUILTIN_THEMES);
  render(
    <AppProvider value={{ store, controller: noop() }}>
      <SettingsModal open={open} onClose={onClose} />
    </AppProvider>,
  );
  return { onClose };
}

describe("SettingsModal", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to Appearance and switches sections via the rail", () => {
    renderModal(true);
    expect(screen.getByLabelText("theme")).toBeDefined(); // Appearance content
    fireEvent.click(screen.getByRole("button", { name: "Connection" }));
    expect(screen.getByLabelText("daemon url")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(screen.getByText("CADRE")).toBeDefined();
  });

  it("invokes onClose from the close button", () => {
    const { onClose } = renderModal(true);
    fireEvent.click(screen.getByLabelText("close settings"));
    expect(onClose).toHaveBeenCalled();
  });
});
