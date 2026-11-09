import { render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { DiscoveredFolder } from "../session-list.js";

const API: DiscoveredFolder = { machineId: "local", path: "/work/api", name: "api", sessionCount: 2, lastActiveAt: "2026-10-19" };
vi.mock("./StartActions.js", async (actual) => ({
  ...(await actual<typeof import("./StartActions.js")>()),
  useLocalImport: () => ({ folders: [API], busy: false, result: undefined, verdict: () => null, run: vi.fn() }),
}));
const { ImportProjectsPage } = await import("./ImportProjectsPage.js");

beforeEach(() => localStorage.clear());

function page(kind: "local" | "relay") {
  const store = createSessionStore();
  store.getState().setAutoRegisterFolders(false);
  if (kind === "relay") {
    store.setState((s) => {
      const contexts = new Map(s.contexts);
      contexts.set(s.active.contextId, { ...contexts.get(s.active.contextId)!, kind: "relay" });
      return { contexts };
    });
  }
  render(<AppProvider value={{ store, controller: {} as unknown as Controller }}><ImportProjectsPage /></AppProvider>);
}

/** The setup's own import step, where folders are chosen: none is ticked to start with. */
it("offers the setup's import, with no folder ticked to start with", () => {
  page("local");
  expect(screen.getByRole("switch", { name: "Auto register" })).toBeDefined();
  expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(false);
  // Drawn, pinned in the page's action bar, and disabled until something is ticked.
  const button = within(screen.getByTestId("import-projects-actions")).getByRole("button", { name: "Import selected folders (0)" });
  expect(button.hasAttribute("disabled")).toBe(true);
  // Not the setup's "when you finish setup": here the switch acts at once.
  expect(screen.getByText("Detected folders stay out of the workspace until you import them.")).toBeDefined();
  expect(screen.queryByText(/finish setup/)).toBeNull();
});

/** A shared workspace already has its projects: local folders are not imported into it from here. */
it("imports nothing into a shared workspace", () => {
  page("relay");
  expect(screen.queryByRole("button", { name: /^Import selected folders/ })).toBeNull();
  expect(screen.queryByRole("switch", { name: "Auto register" })).toBeNull();
  expect(screen.getByText(/available in your local workspace/)).toBeDefined();
});
