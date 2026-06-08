import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    spawn: vi.fn(),
    openSession: vi.fn(),
    sendInput: vi.fn(),
    decide: vi.fn(),
  };
}

describe("App mount", () => {
  it("renders with an empty store without a render loop", () => {
    const store = createSessionStore();
    const controller = noopController();
    render(
      <AppProvider value={{ store, controller }}>
        <App />
      </AppProvider>,
    );
    // Reaching here means no infinite-render/throw; assert a known control is present.
    expect(screen.getByText("Connect")).toBeDefined();
  });
});
