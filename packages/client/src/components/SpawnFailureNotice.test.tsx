import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SpawnFailureNotice } from "./SpawnFailureNotice.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

/** Only the provider needs one; the notice reads the store and calls no command. */
const controller = {} as Controller;

function mount(store: ReturnType<typeof createSessionStore>) {
  return render(
    <AppProvider value={{ store, controller }}>
      <SpawnFailureNotice />
    </AppProvider>,
  );
}

describe("SpawnFailureNotice", () => {
  it("renders nothing until a spawn has failed", () => {
    mount(createSessionStore());
    expect(screen.queryByLabelText("spawn failed")).toBeNull();
  });

  it("shows the daemon's own reason, which is the only thing that says which refusal it was", () => {
    const store = createSessionStore();
    store.getState().setSpawnFailure({ sessionId: "app-7", reason: "no adapter for vendor codex (id codex-app-server)" });
    mount(store);

    const notice = screen.getByLabelText("spawn failed");
    expect(notice.textContent).toContain("no adapter for vendor codex (id codex-app-server)");
    expect(notice.getAttribute("role")).toBe("alert");
  });

  it("dismisses, and stays dismissed", () => {
    const store = createSessionStore();
    store.getState().setSpawnFailure({ sessionId: "app-7", reason: "spawn requires cwd or target" });
    mount(store);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByLabelText("spawn failed")).toBeNull();
    expect(store.getState().spawnFailure).toBeUndefined();
  });
});
