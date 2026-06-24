import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { AboutSettings } from "./AboutSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AboutSettings", () => {
  it("renders the app name and falls back to the dev version outside Tauri", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings />
      </AppProvider>,
    );
    expect(screen.getByText("CADRE")).toBeDefined();
    expect(screen.getByText("dev")).toBeDefined();
  });
});
