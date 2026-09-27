import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The document page's chunk failing to load -- a tab left open across a deploy that renamed it.
 * Its own file because the mock replaces the module for every test in the file.
 */
vi.mock("./pages/Legal.js", () => {
  throw new Error("Failed to fetch dynamically imported module");
});

const { App } = await import("./App.js");

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("a /privacy or /terms chunk that will not load", () => {
  it("says so and offers a reload, rather than unmounting the app", async () => {
    window.history.replaceState(null, "", "/privacy");
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe("This page could not be loaded. Reload to try again.");
    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
  });
});
