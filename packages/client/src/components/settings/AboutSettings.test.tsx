import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { AboutSettings } from "./AboutSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AboutSettings", () => {
  it("renders the app name and a version a bug report can quote", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings />
      </AppProvider>,
    );
    expect(screen.getByText("CADRE")).toBeDefined();
    // There is no Tauri runtime under jsdom, which is the *interesting* case: this panel is the one
    // place a preview tester can read the build number without a terminal, and it used to answer
    // "dev" wherever the IPC was absent. `findByText` because the version arrives from an effect.
    expect(await screen.findByText(BUILD_VERSION)).toBeDefined();
    expect(BUILD_VERSION).not.toBe("dev");
  });
});
