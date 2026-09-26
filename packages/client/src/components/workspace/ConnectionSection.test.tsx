import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ConnectionSection } from "./ConnectionSection.js";

// A connection error carries a URL or a daemon's own words. It sits under the action row, not
// squeezed beside Connect, and is an alert, so it is heard and breaks whole (the app's alert rule).
it("puts a connection error under the action row, as an alert", () => {
  const store = createSessionStore();
  store.setState({ connection: "disconnected", connectionError: "could not reach ws://a-very-long-hostname-with-no-spaces.example.test:7878/relay" } as never);
  render(
    <AppProvider value={{ store, controller: { connectActive: async () => undefined } as unknown as Controller }}>
      <ConnectionSection />
    </AppProvider>,
  );
  const error = screen.getByRole("alert");
  expect(error.textContent).toMatch(/could not reach/);
  const connect = screen.getByRole("button", { name: "Connect" });
  expect(connect.parentElement!.contains(error)).toBe(false);
});
