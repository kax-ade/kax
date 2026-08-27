/**
 * The user card, and the property that decided its shape: it opens from **any** host.
 *
 * The pane this replaced could only ever serve the transcript — the other places a person's name
 * appears have no editor area to open into. So the case that matters most here is the one inside a
 * dialog, which is where the pane was unusable and where a second modal would have been absurd.
 */

import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { Dialog, DialogContent } from "./ui/dialog.js";
import { UserCard } from "./UserCard.js";

const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

function mount(node: React.ReactNode, seed?: (store: ReturnType<typeof createSessionStore>) => void) {
  const store = createSessionStore();
  store.getState().setUserId("u-me");
  seed?.(store);
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller: {} as unknown as Controller }}>{node}</AppProvider>
    </PlatformProvider>,
  );
  return store;
}

/** Someone the client can name, via the presence roster that feeds `knownUsers`. */
function seedBea(store: ReturnType<typeof createSessionStore>) {
  store.getState().applyEvent({
    type: "presence",
    sessionId: "s-1",
    viewers: [{ userId: "u-bea", name: "Bea" }],
  });
}

beforeEach(() => localStorage.clear());

describe("user card", () => {
  it("opens on click and names the person", async () => {
    mount(<UserCard userId="u-bea" label="about Bea">Bea</UserCard>, seedBea);
    expect(screen.queryByText("Status")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "about Bea" }));
    await waitFor(() => expect(screen.getByText("Status")).toBeDefined());
    // Resolved through presence, so the *live* name and an online reading, not the trigger's text.
    expect(screen.getAllByText("Bea").length).toBeGreaterThan(0);
    expect(screen.getByText("Online")).toBeDefined();
  });

  it("opens from inside a dialog, which is what the editor pane could never do", async () => {
    // **The case that decided the shape.** The machine's people list lives in
    // `MachineSettingsModal`; a pane would have opened behind it, and a modal on top of it would be
    // a modal stacked on a modal. A portalled popover nests inside the dialog's dismissable layer.
    mount(
      <Dialog open>
        <DialogContent aria-label="machine settings">
          <UserCard userId="u-bea" label="about Bea">Bea</UserCard>
        </DialogContent>
      </Dialog>,
      seedBea,
    );

    await userEvent.click(screen.getByRole("button", { name: "about Bea" }));
    await waitFor(() => expect(screen.getByText("Status")).toBeDefined());
    // And the dialog is still there: opening a card must not dismiss what it was opened from.
    expect(screen.getByLabelText("machine settings")).toBeDefined();
  });

  it("closes on Escape and gives focus back to the trigger", async () => {
    mount(<UserCard userId="u-bea" label="about Bea">Bea</UserCard>, seedBea);
    const trigger = screen.getByRole("button", { name: "about Bea" });
    await userEvent.click(trigger);
    await waitFor(() => expect(screen.getByText("Status")).toBeDefined());

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Status")).toBeNull());
    // Focus back where it came from, or a keyboard reader is dropped at the top of the document
    // having just dismissed something.
    expect(document.activeElement).toBe(trigger);
  });

  it("Escape inside a dialog closes only the card, leaving the dialog open", async () => {
    // The nested-layer property the popover was chosen for. If Escape fell through to the dialog,
    // asking who somebody is would close the machine settings the reader was in the middle of.
    // Raised by an independent review as untested.
    mount(
      <Dialog open>
        <DialogContent aria-label="machine settings">
          <UserCard userId="u-bea" label="about Bea">Bea</UserCard>
        </DialogContent>
      </Dialog>,
      seedBea,
    );
    await userEvent.click(screen.getByRole("button", { name: "about Bea" }));
    await waitFor(() => expect(screen.getByText("Status")).toBeDefined());

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Status")).toBeNull());
    expect(screen.getByLabelText("machine settings")).toBeDefined();
  });

  it("names the card itself, not only its trigger", async () => {
    // Radix gives the content `role="dialog"`; without its own name a screen reader announces just
    // "dialog" once focus moves in. Raised by an independent review.
    mount(<UserCard userId="u-bea" label="about Bea">Bea</UserCard>, seedBea);
    await userEvent.click(screen.getByRole("button", { name: "about Bea" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "about Bea" })).toBeDefined());
  });

  it("shows the snapshot name for somebody this relay cannot resolve", async () => {
    // The `foreign` state: the id belongs to another relay's namespace, so the only thing known is
    // the name the mention carried. Heading and explanation have to agree.
    mount(<UserCard userId="u-elsewhere" fallbackName="Someone Else" label="about Someone Else">@Someone Else</UserCard>);

    await userEvent.click(screen.getByRole("button", { name: "about Someone Else" }));
    await waitFor(() => expect(screen.getByRole("note")).toBeDefined());
    expect(screen.getByRole("note").textContent).toContain("not in this relay");
    expect(screen.getAllByText("Someone Else").length).toBeGreaterThan(0);
  });

  it("does not open whatever it is nested inside", async () => {
    // Names sit inside clickable rows -- a chat row, a permissions row. Asking who somebody is must
    // not also open their conversation.
    const rowClick = vi.fn();
    mount(
      // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={rowClick}>
        <UserCard userId="u-bea" label="about Bea">Bea</UserCard>
      </div>,
      seedBea,
    );

    await userEvent.click(screen.getByRole("button", { name: "about Bea" }));
    await waitFor(() => expect(screen.getByText("Status")).toBeDefined());
    expect(rowClick).not.toHaveBeenCalled();
  });
});
