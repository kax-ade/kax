import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DirtySwitchDialog } from "./DirtySwitchDialog.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

/** Only the provider needs one; the dialog reads the store and calls no command. */
const controller = {} as Controller;

function mount(store: ReturnType<typeof createSessionStore>) {
  return render(
    <AppProvider value={{ store, controller }}>
      <DirtySwitchDialog />
    </AppProvider>,
  );
}

describe("DirtySwitchDialog", () => {
  it("renders nothing while no switch is waiting on the prompt", () => {
    mount(createSessionStore());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // The load-bearing escape hatch: every way of closing the dialog that is not a button -
  // Escape, the overlay - must map through onOpenChange(false) to a "cancel", because a switch
  // suspended on an unanswered prompt would hang its queue forever.
  it("Escape answers the suspended switch with cancel and takes the prompt down", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const pending = store.getState().requestDirtyConfirm();
    mount(store);

    expect(screen.getByRole("dialog", { name: "Unsaved changes" })).toBeDefined();
    await user.keyboard("{Escape}");

    await expect(pending).resolves.toBe("cancel");
    expect(store.getState().dirtyConfirm).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
